// M1.5 matcher — pure functions, no DOM, no chrome APIs, no network.
// Works in the extension (loaded as a classic script -> globalThis.EDMatcher)
// and in node (module.exports) for unit tests.
//
// Matching signals (per PLAN.md §6.5): exact signed amount + approximate date only.
// Date is a RANKING hint, not a hard filter: candidates inside the preferred window
// (default ±10 days) win; anything only found further out (up to ±30 days) is
// flagged needs_review. Ambiguity is always flagged, never guessed.

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.EDMatcher = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const MONTHS = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  };

  const DEFAULT_DATE_WINDOW_DAYS = 10;
  const HARD_DATE_WINDOW_DAYS = 30;
  const HIGH_CONFIDENCE = 0.85;
  // Default EveryDollar merchant prefix (the user's naming convention). Can be
  // overridden via the extension's saved settings.
  const DEFAULT_DESCRIPTION_PREFIX = "Amazon - ";
  // Bump when order-detail title parsing changes (shared by background.js and
  // stage-pipeline.js so the two copies cannot drift).
  const ORDER_TITLES_VERSION = 5;

  function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // Matches an EveryDollar merchant already renamed with the description prefix
  // (e.g. "Amazon - Shoes"), or the legacy dash/colon convention.
  function isAlreadyNamedMerchant(merchant, descriptionPrefix) {
    const mTrim = String(merchant || "").trim();
    const prefix =
      descriptionPrefix === undefined || descriptionPrefix === null
        ? DEFAULT_DESCRIPTION_PREFIX
        : String(descriptionPrefix);
    if (prefix.trim()) {
      const re = new RegExp("^" + escapeRegex(prefix) + "\\S", "i");
      if (re.test(mTrim)) return true;
    }
    return /^amazon\s*[-–—:]\s*\S/i.test(mTrim);
  }

  // ---------- normalization helpers ----------

  // "Dec 16, 2026" (Amazon row) -> "2026-12-16"
  function parseAmazonDate(str) {
    if (!str) return null;
    const s = String(str).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/);
    if (!m) return null;
    const mon = MONTHS[m[1].slice(0, 4).toLowerCase()] || MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (!mon) return null;
    const day = String(parseInt(m[2], 10)).padStart(2, "0");
    return `${m[3]}-${String(mon).padStart(2, "0")}-${day}`;
  }

  // "-$13.00" / "+$20.55" / "$1,234.56" -> signed cents
  function parseAmazonMoney(str) {
    if (str === null || str === undefined) return null;
    const s = String(str).trim();
    const neg = /(^|[^+\-\d])-\s*\$|^-\$/.test(s) || /-\s*\d/.test(s);
    const m = s.match(/(\d[\d,]*(?:\.\d{1,2})?)/);
    if (!m) return null;
    const abs = Math.round(parseFloat(m[1].replace(/,/g, "")) * 100);
    return neg ? -abs : abs;
  }

  function dayNumber(isoDate) {
    // days since epoch for a YYYY-MM-DD string (UTC, avoids DST issues)
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate || "");
    if (!m) return null;
    return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000);
  }

  function dateDiffDays(a, b) {
    const da = dayNumber(a);
    const db = dayNumber(b);
    if (da === null || db === null) return null;
    return da - db;
  }

  function isAmazonMerchant(merchant) {
    return /amazon|amzn/i.test(String(merchant || ""));
  }

  // Amazon row text classification. Prime / Prime Video / ad-free / digital orders
  // are subscriptions, not product orders (per PLAN.md §6.7 note).
  function chargeKind(row) {
    const text = String((row && row.text) || "");
    const orderId = String((row && row.orderId) || "");
    if (/\bAd free for PrimeVideo\b|Prime Video Channels|Prime Video/i.test(text)) return "prime_video";
    if (/\bAmazon Prime\b|^D01-/.test(orderId) || /Prime Membership/i.test(text)) return "prime";
    return "product";
  }

  // Normalize captured paymentsRows -> AmazonCharge[].
  // Each row gets a stable synthetic id; identical genuine rows (e.g. 4 refunds
  // with the same amount/order/date) get distinct occurrence indices.
  function normalizeAmazonCharges(scanOrRows) {
    const rows = Array.isArray(scanOrRows) ? scanOrRows : (scanOrRows && scanOrRows.paymentsRows) || [];
    const occ = {};
    const out = [];
    for (const r of rows) {
      if (!r) continue;
      const date = parseAmazonDate(r.date);
      const money = Array.isArray(r.money) ? r.money : r.money ? [r.money] : [];
      const amounts = money.map(parseAmazonMoney).filter((v) => v !== null);
      if (date === null || amounts.length === 0) continue;
      // A payment row should have exactly one amount; if several, take the signed one.
      const signed = amounts.find((v) => v < 0) || amounts[0];
      const status = r.status || (signed > 0 ? "refunded" : "charged");
      const orderId = r.orderId || null;
      const key = [date, signed, orderId || "", status].join("|");
      occ[key] = (occ[key] || 0) + 1;
      out.push({
        id: `amz|${key}|${occ[key]}`,
        date,
        amountCents: signed,
        orderId,
        status,
        kind: chargeKind(r),
        text: r.text || "",
      });
    }
    return out;
  }

  // Normalize EveryDollar API transaction objects -> EDTransaction[].
  // Filters tombstones (deletedAt !== null) and non-Amazon merchants.
  function normalizeEdTransactions(bodyOrArray, opts) {
    opts = opts || {};
    let arr = bodyOrArray;
    if (arr && !Array.isArray(arr)) arr = arr.transactions || arr.body || arr.body?.transactions;
    if (!Array.isArray(arr)) arr = [];
    const out = [];
    for (const t of arr) {
      if (!t) continue;
      if (t.deletedAt !== null && t.deletedAt !== undefined) continue;
      const merchant = t.merchant || t.merchantName || t.name || "";
      if (!opts.allMerchants && !isAmazonMerchant(merchant)) continue;
      let amountCents = t.amountCents;
      if (amountCents === undefined) amountCents = t.amount;
      if (typeof amountCents !== "number") amountCents = parseInt(amountCents, 10);
      if (!isFinite(amountCents)) continue;
      // EveryDollar transaction `amount` is already in cents.
      const allocations = Array.isArray(t.allocations) ? t.allocations : [];
      const mTrim = String(merchant || "").trim();
      out.push({
        id: t.id || t.transactionId || "",
        date: t.date ? String(t.date).slice(0, 10) : null,
        merchant,
        amountCents,
        allocations,
        isUnassigned: allocations.length === 0,
        // "<prefix><desc>" means the extension (or the user) already matched it.
        alreadyNamed: isAlreadyNamedMerchant(mTrim, opts.descriptionPrefix),
        // Only plain "Amazon" rows are new/untitled targets; "Amazon Prime",
        // "Prime Video Channels", "Amazon - ..." are not.
        isPlainAmazon: /^amazon$/i.test(mTrim),
      });
    }
    return out;
  }

  // ---------- matching ----------

  // Build logical candidate groups by (orderId, date, amountCents, status).
  // Identical genuine charges (same order, date, amount) collapse into one group
  // with multiplicity, so 4 refunds on the same order still match 4 ED refunds 1:1.
  function groupCharges(charges) {
    const groups = new Map();
    for (const c of charges) {
      const key = [c.orderId || "", c.date, c.amountCents, c.status].join("|");
      if (!groups.has(key)) groups.set(key, { key, orderId: c.orderId, date: c.date, amountCents: c.amountCents, status: c.status, kind: c.kind, charges: [] });
      groups.get(key).charges.push(c);
    }
    return Array.from(groups.values());
  }

  function signedAmountMatches(txnAmount, chargeAmount) {
    // Expenses are negative in both sources, refunds positive in both.
    return txnAmount === chargeAmount;
  }

  /**
   * matchTransactions({ transactions, charges, orders, dateWindowDays, hardWindowDays })
   *   transactions: normalized EDTransaction[] (from normalizeEdTransactions)
   *   charges:      normalized AmazonCharge[]   (from normalizeAmazonCharges)
   *   orders:       optional { [orderId]: { titles, placedDate } } enrichment
   *
   * Returns { proposals, consumedChargeIds, ledger }.
   * proposal.status: "proposed" | "needs_review" | "unmatched"
   */
  function matchTransactions(input) {
    const opts = input || {};
    const dateWindow = opts.dateWindowDays || DEFAULT_DATE_WINDOW_DAYS;
    const hardWindow = opts.hardWindowDays || HARD_DATE_WINDOW_DAYS;
    const orders = opts.orders || {};

    const txns = (opts.transactions || []).slice();
    const charges = (opts.charges || []).slice();
    const consumed = new Set(opts.consumedChargeIds || []);

    // Process ED transactions oldest-first so charge consumption is deterministic.
    txns.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.id).localeCompare(String(b.id)));

    const proposals = [];
    for (const txn of txns) {
      const base = {
        txnId: txn.id,
        date: txn.date,
        merchant: txn.merchant,
        amountCents: txn.amountCents,
        isRefund: txn.amountCents > 0,
        isUnassigned: !!txn.isUnassigned,
      };

      // Only unassigned transactions get matched (already-allocated rows are skipped).
      if (!txn.isUnassigned) {
        proposals.push({ ...base, status: "skipped_allocated", confidence: 0, reasons: ["already has an allocation"], match: null });
        continue;
      }

      const merchantTrim = String(txn.merchant || "").trim();
      const alreadyNamed =
        txn.alreadyNamed !== undefined
          ? txn.alreadyNamed
          : isAlreadyNamedMerchant(merchantTrim, opts.descriptionPrefix);
      const isPlainAmazon =
        txn.isPlainAmazon !== undefined ? txn.isPlainAmazon : /^amazon$/i.test(merchantTrim);

      // Already renamed to "Amazon - <desc>" -> already matched, leave it alone.
      if (alreadyNamed) {
        proposals.push({
          ...base,
          status: "skipped_already_matched",
          confidence: 0,
          reasons: ["merchant already reads 'Amazon - ...' — already matched"],
          match: null,
        });
        continue;
      }

      // Only plain "Amazon" rows are new untitled targets (not subscriptions/digital).
      if (isPlainAmazon === false) {
        proposals.push({
          ...base,
          status: "skipped_not_target",
          confidence: 0,
          reasons: ["merchant is not plain 'Amazon' (subscription/digital or other name) — not a new target"],
          match: null,
        });
        continue;
      }

      const available = charges.filter((c) => !consumed.has(c.id) && signedAmountMatches(txn.amountCents, c.amountCents));
      const groups = groupCharges(available).map((g) => ({
        ...g,
        delta: dateDiffDays(g.date, txn.date),
      }));

      const inWindow = groups.filter((g) => Math.abs(g.delta) <= dateWindow);
      const nearWindow = groups.filter((g) => Math.abs(g.delta) > dateWindow && Math.abs(g.delta) <= hardWindow);

      const pickGroup = (g, status, confidence, reasons, extra) => {
        const charge = g.charges.find((c) => !consumed.has(c.id));
        consumed.add(charge.id);
        const order = g.orderId ? orders[g.orderId] || null : null;
        return {
          ...base,
          status,
          confidence: Math.round(confidence * 100) / 100,
          reasons,
          match: {
            chargeId: charge.id,
            chargeIds: [charge.id],
            orderId: g.orderId,
            amazonDate: g.date,
            amazonAmountCents: g.amountCents,
            amazonStatus: g.status,
            kind: g.kind,
            dateDeltaDays: g.delta,
            titles: (order && order.titles) || [],
            items: (order && order.items) || [],
            placedDate: (order && order.placedDate) || null,
          },
          ...(extra || {}),
        };
      };

      if (inWindow.length === 1) {
        const g = inWindow[0];
        const absDelta = Math.abs(g.delta);
        let conf = 0.98 - Math.min(absDelta, 10) * 0.015;
        const reasons = [`exact amount ${txn.amountCents}`, `date delta ${g.delta}d (within ±${dateWindow})`, "unique candidate in window"];
        if (g.kind !== "product") reasons.push(`subscription/digital (${g.kind})`);
        if (nearWindow.length > 0) {
          // Candidates beyond the preferred window are only a weak penalty:
          // date is a ranking hint, and the in-window candidate is unique.
          conf -= 0.05;
          reasons.push(`${nearWindow.length} other same-amount candidate(s) outside ±${dateWindow}d window`);
        }
        const status = conf >= HIGH_CONFIDENCE ? "proposed" : "needs_review";
        const extra = nearWindow.length > 0 ? { altCandidates: nearWindow.map(summarizeGroup) } : undefined;
        proposals.push(pickGroup(g, status, conf, reasons, extra));
        continue;
      }

      if (inWindow.length > 1) {
        proposals.push({
          ...base,
          status: "needs_review",
          confidence: 0,
          reasons: [`${inWindow.length} distinct same-amount candidates within ±${dateWindow}d`, "ambiguous — not guessed"],
          match: null,
          candidates: inWindow.map(summarizeGroup),
        });
        continue;
      }

      if (nearWindow.length >= 1) {
        const g = nearWindow[0];
        const reasons = [
          `exact amount ${txn.amountCents}`,
          `only match is ${Math.abs(g.delta)}d away (outside ±${dateWindow}d, within ±${hardWindow}d)`,
        ];
        if (nearWindow.length > 1) reasons.push(`${nearWindow.length} candidates even out here`);
        proposals.push(
          pickGroup(g, "needs_review", 0.55, reasons, {
            altCandidates: nearWindow.length > 1 ? nearWindow.slice(1).map(summarizeGroup) : undefined,
          })
        );
        continue;
      }

      // No exact-amount candidate: try a grouped match (sum of >=2 charges equals txn amount).
      const grouped = findGroupedMatch(txn, charges, consumed, dateWindow, hardWindow);
      if (grouped) {
        for (const c of grouped.charges) consumed.add(c.id);
        proposals.push({
          ...base,
          status: "needs_review",
          confidence: 0.5,
          reasons: [`grouped amount from ${grouped.charges.length} charges (sum ${grouped.sumCents})`, "grouped match — needs review"],
          match: {
            chargeId: null,
            chargeIds: grouped.charges.map((c) => c.id),
            orderId: grouped.orderId || null,
            amazonDate: grouped.charges[0].date,
            amazonAmountCents: grouped.sumCents,
            amazonStatus: grouped.charges[0].status,
            kind: "grouped",
            dateDeltaDays: grouped.delta,
            titles: [],
            items: [],
            placedDate: null,
          },
        });
        continue;
      }

      proposals.push({
        ...base,
        status: "unmatched",
        confidence: 0,
        reasons: ["no Amazon charge with this amount within ±" + hardWindow + "d"],
        match: null,
      });
    }

    return { proposals, consumedChargeIds: Array.from(consumed), ledger: Array.from(consumed) };
  }

  function summarizeGroup(g) {
    return {
      orderId: g.orderId,
      date: g.date,
      amountCents: g.amountCents,
      status: g.status,
      count: g.charges.length,
      deltaDays: g.delta,
    };
  }

  // Look for 2–3 unconsumed charges that sum to txn.amountCents, from the same order
  // (preferred) or within a ±2-day span, inside the hard window. Only returns a
  // result when the combination is unique; ambiguity -> null (stays unmatched).
  function findGroupedMatch(txn, charges, consumed, dateWindow, hardWindow) {
    const pool = charges.filter((c) => {
      if (consumed.has(c.id)) return false;
      const d = dateDiffDays(c.date, txn.date);
      return d !== null && Math.abs(d) <= hardWindow;
    });
    if (pool.length < 2) return null;
    const target = txn.amountCents;
    const found = [];
    // pairs
    for (let i = 0; i < pool.length; i++) {
      for (let j = i + 1; j < pool.length; j++) {
        if (pool[i].amountCents + pool[j].amountCents === target) found.push([pool[i], pool[j]]);
      }
    }
    // triples
    for (let i = 0; i < pool.length; i++) {
      for (let j = i + 1; j < pool.length; j++) {
        for (let k = j + 1; k < pool.length; k++) {
          if (pool[i].amountCents + pool[j].amountCents + pool[k].amountCents === target) found.push([pool[i], pool[j], pool[k]]);
        }
      }
    }
    if (found.length !== 1) return null; // none or ambiguous
    const combo = found[0];
    // Prefer combinations from one order; a mixed-order combo is allowed but marked.
    const sameOrder = combo.every((c) => c.orderId && c.orderId === combo[0].orderId);
    const deltas = combo.map((c) => Math.abs(dateDiffDays(c.date, txn.date)));
    const combined = {
      charges: combo,
      sumCents: combo.reduce((s, c) => s + c.amountCents, 0),
      orderId: sameOrder ? combo[0].orderId : null,
      delta: Math.max(...deltas),
    };
    return combined;
  }

  // ---------- deterministic product-title summarizer ----------
  // A compact shortcut list of common categories, followed by a generic
  // head-phrase extractor. The rules are deliberately NOT an exhaustive
  // product taxonomy: anything not matched falls through to
  // fallbackHeadTitle(), which pulls the natural product phrase out of the
  // title using generic heuristics (separators, specs, marketing words).
  // No AI — deterministic, fast, and debuggable.
  const TITLE_CATEGORY_RULES = [
    // Books / media (checked early: "The Smart Cookie: A Story About…" is a book, not food)
    [/\b(?:story about|board book|picture book|paperback|hardcover|novel|book)\b/i, "Book"],
    [/\b(?:dvd|blu-?ray)\b/i, "Movie"],
    [/\b(?:video ?game|ps[45]|xbox|nintendo switch)\b/i, "Video game"],

    // Kitchen appliances before their base nouns ("coffee maker" before "coffee")
    [/\bcoffee (?:maker|machine|pot)\b/i, "Coffee maker"],
    [/\bair fryer\b/i, "Air fryer"],
    [/\b(?:slow cooker|crock ?pot|pressure cooker|instant pot)\b/i, "Slow cooker"],
    [/\btoaster(?: oven)?\b/i, "Toaster"],
    [/\b(?:blender|food processor|rice cooker|electric (?:grill|skillet|griddle))\b/i, "Kitchen appliance"],
    [/\bmicrowave\b/i, "Microwave"],
    [/\bkettle\b/i, "Kettle"],
    [/\bmixer\b/i, "Mixer"],
    [/\bvacuum\b/i, "Vacuum"],
    [/\bhumidifier\b/i, "Humidifier"],
    [/\bair purifier\b/i, "Air purifier"],
    [/\b(?:space |tower |desk |ceiling |box )?fan\b/i, "Fan"],
    [/\bheater\b/i, "Heater"],

    // Paper / cleaning / laundry
    [/\bpaper[\s-]?towels?\b/i, "Paper towels"],
    [/\btoilet paper\b|\bbath tissue\b/i, "Toilet paper"],
    [/\bfacial tissues?\b|\btissues?\b/i, "Tissues"],
    [/\bnapkins?\b/i, "Napkins"],
    [/\b(?:trash|garbage|recycling) bags?\b/i, "Trash bags"],
    [/\b(?:storage|sandwich|zip|slider|freezer) bags?\b/i, "Storage bags"],
    [/\b(?:alumin(?:um|ium) )?foil\b/i, "Aluminum foil"],
    [/\b(?:plastic|cling) wrap\b/i, "Plastic wrap"],
    [/\b(?:parchment|wax) paper\b/i, "Parchment paper"],
    [/\b(?:laundry|washer)\b.*\bdetergent\b|\blaundry detergent\b/i, "Laundry detergent"],
    [/\bdish(?:washing)? (?:soap|detergent|liquid|pods?)\b/i, "Dish soap"],
    [/\b(?:dryer sheets?|fabric softener)\b/i, "Laundry sheets"],
    [/\b(?:disinfecting|cleaning|baby|flushable)? ?wipes?\b/i, "Wipes"],
    [/\bdiapers?\b|\bpull-?ups?\b/i, "Diapers"],
    [/\b(?:all-?purpose |bathroom |kitchen |floor )?cleaner\b|\bcleaning spray\b/i, "Cleaner"],
    [/\bsponges?\b/i, "Sponges"],
    [/\b(?:hand|bar|body|face) soap\b|\bbody wash\b|\bshower gel\b/i, "Soap"],
    [/\bshampoo\b/i, "Shampoo"],
    [/\bconditioner\b/i, "Conditioner"],

    // Personal care
    [/\btoothpaste\b/i, "Toothpaste"],
    [/\btoothbrushes?\b/i, "Toothbrush"],
    [/\bdeodorant\b|\bantiperspirant\b/i, "Deodorant"],
    [/\blotion\b|\bmoisturi[sz]er\b/i, "Lotion"],
    [/\bsunscreen\b|\bspf\b/i, "Sunscreen"],
    [/\brazor(?:s| blades?)?\b/i, "Razor"],
    [/\bvitamins?\b|\bmultivitamin\b|\bsupplements?\b/i, "Vitamins"],
    [/\b(?:hair )?dryer\b/i, "Hair dryer"],
    [/\bmakeup\b|\bcosmetics?\b/i, "Makeup"],

    // Gift/party supplies (before food: "Christmas Treat Gift Bags ... Candy")
    [/\b(?:gift|treat|favor|party|goodie) bags?\b|\bparty favors?\b/i, "Gift bags"],
    [/\b(?:gift|wrapping) (?:wrap|paper)\b|\bwrapping paper\b/i, "Gift wrap"],

    // Food / pantry
    [/\b(?:dog|puppy) (?:food|treats?)\b/i, "Dog food"],
    [/\b(?:cat|kitten) (?:food|treats?|litter)\b/i, "Cat food"],
    [/\bpet (?:food|treats?)\b/i, "Pet food"],
    [/\bcoffee (?:beans?|pods?|grounds?)\b|\bcoffee\b/i, "Coffee"],
    [/\btea\b|\btea bags?\b/i, "Tea"],
    [/\bprotein (?:powder|shake)\b/i, "Protein powder"],
    [/\bcereal\b/i, "Cereal"],
    [/\boatmeal\b/i, "Oatmeal"],
    [/\bpasta\b|\bspaghetti\b|\bnoodles?\b/i, "Pasta"],
    [/\brice\b/i, "Rice"],
    [/\b(?:olive|cooking|vegetable) oil\b/i, "Oil"],
    [/\b(?:pasta|tomato|hot|soy|bbq|barbecue|teriyaki) sauce\b/i, "Sauce"],
    [/\bseasoning\b|\bspices?\b/i, "Seasoning"],
    [/\bchocolates?\b/i, "Chocolate"],
    [/\bcandy\b|\bcandies\b/i, "Candy"],
    [/\bchips?\b/i, "Chips"],
    [/\bcookies?\b|\bbiscuits?\b/i, "Cookies"],
    [/\bcrackers?\b/i, "Crackers"],
    [/\b(?:granola|protein|snack|cereal) bars?\b/i, "Snack bars"],
    [/\bsnacks?\b/i, "Snacks"],
    [/\b(?:spring|sparkling|drinking) water\b|\bwater (?:bottles? pack|case)\b/i, "Bottled water"],
    [/\bwater bottles?\b|\binsulated bottle\b/i, "Water bottle"],
    [/\b(?:soda|soft drink|juice)\b/i, "Drink"],
    [/\b(?:baby )?formula\b/i, "Baby formula"],
    [/\bsoup\b|\bbroth\b/i, "Soup"],
    [/\bpopcorn\b/i, "Popcorn"],

    // Clothing / accessories
    [/\bno show socks?\b|\bsocks?\b/i, "Socks"],
    [/\bromper\b|\bjumpsuit\b|\bonesie\b/i, "Romper"],
    [/\bpajamas?\b|\bpjs?\b|\bsleepwear\b/i, "Pajamas"],
    [/\b(?:t-?shirts?|tees?)\b/i, "T-shirt"],
    [/\bshirts?\b/i, "Shirt"],
    [/\b(?:sweatpants|leggings|joggers|pants|trousers|jeans)\b/i, "Pants"],
    [/\bshorts\b/i, "Shorts"],
    [/\bdress(?:es)?\b/i, "Dress"],
    [/\b(?:jacket|coat)\b/i, "Jacket"],
    [/\bhoodie\b|\bhooded\b/i, "Hoodie"],
    [/\bsweatshirt\b|\bpullover\b|\bcrewneck\b/i, "Sweatshirt"],
    [/\bsweater\b|\bcardigan\b/i, "Sweater"],
    [/\bsneakers?\b|\brunning shoes?\b|\bshoes?\b/i, "Shoes"],
    [/\bboots?\b/i, "Boots"],
    [/\bsandals?\b|\bslippers?\b/i, "Slippers"],
    [/\bhats?\b|\bcap\b|\bbeanie\b/i, "Hat"],
    [/\bgloves?\b|\bmittens?\b/i, "Gloves"],
    [/\bscarf\b|\bscarves\b/i, "Scarf"],
    [/\bunderwear\b|\bboxers?\b|\bbriefs?\b|\bundershirts?\b/i, "Underwear"],
    [/\bswimsuit\b|\bbathing suit\b|\bswim trunks\b/i, "Swimsuit"],
    [/\bsunglasses\b/i, "Sunglasses"],
    [/\bnecklace\b|\bbracelet\b|\bearrings?\b|\bjewelry\b/i, "Jewelry"],
    [/\bbackpack\b/i, "Backpack"],
    [/\bhandbag\b|\bpurse\b|\btote bag\b/i, "Handbag"],
    [/\bluggage\b|\bsuitcase\b/i, "Luggage"],
    [/\bumbrella\b/i, "Umbrella"],

    // Home / decor / bedding
    [/\bpaper chains?\b/i, "Paper chain"],
    [/\bgarland\b/i, "Garland"],
    [/\b(?:christmas|holiday) (?:decor|ornaments?|garland|wreath|lights?)\b/i, "Holiday decor"],
    [/\bstring lights?\b|\bfairy lights?\b/i, "String lights"],
    [/\bcandles?\b/i, "Candles"],
    [/\btowels?\b|\btowel set\b/i, "Towel"],
    [/\bblanket\b/i, "Blanket"],
    [/\bbed ?sheets?\b|\b(?:bedding|fitted|flat) sheets?\b|\bsheet sets?\b|\b(?:queen|king|full|twin|california king)(?: size)? sheets?\b|\bpillow ?cases?\b|\bduvet cover\b/i, "Bed sheets"],
    [/\bpillows?\b/i, "Pillow"],
    [/\bcurtains?\b|\bdrapes?\b/i, "Curtains"],
    [/\brug\b|\bdoormat\b|\bbath mat\b/i, "Rug"],
    [/\b(?:table |floor |desk )?lamp\b|\blight fixture\b/i, "Lamp"],
    [/\b(?:light )?bulbs?\b/i, "Light bulbs"],
    [/\bbatter(?:y|ies)\b/i, "Batteries"],
    [/\bpower strip\b|\bsurge protector\b/i, "Power strip"],
    [/\bcharger\b|\bcharging cable\b/i, "Charger"],
    [/\bcables?\b/i, "Cable"],
    [/\bphone case\b|\bcase for\b/i, "Phone case"],
    [/\bscreen protector\b/i, "Screen protector"],
    [/\bheadphones?\b|\bearbuds?\b|\bearphones?\b/i, "Headphones"],
    [/\bspeaker\b/i, "Speaker"],
    [/\bkeyboard\b/i, "Keyboard"],
    [/\bmouse ?pad\b/i, "Mouse pad"],
    [/\b(?:wireless |gaming |computer )?mouse\b/i, "Mouse"],
    [/\bmonitor\b/i, "Monitor"],
    [/\bwebcam\b/i, "Webcam"],
    [/\b(?:ring )?light\b/i, "Ring light"],
    [/\btripod\b/i, "Tripod"],
    [/\bmicrophone\b|\bmic\b/i, "Microphone"],
    [/\bprojector\b/i, "Projector"],
    [/\b(?:usb |flash )?drive\b|\b(?:sd|memory) card\b/i, "Memory card"],
    [/\bsmart plug\b/i, "Smart plug"],
    [/\bcamera\b/i, "Camera"],
    [/\blaptop stand\b/i, "Stand"],

    // Toys / kids / games
    [/\blego\b|\bbuilding blocks?\b/i, "Building blocks"],
    [/\bdolls?\b|\bfigurines?\b/i, "Doll"],
    [/\bpuzzles?\b/i, "Puzzle"],
    [/\bboard game\b|\bcard game\b|\bplaying cards\b/i, "Game"],
    [/\bstuffed (?:animal|toy)\b|\bplush\b/i, "Plush toy"],
    [/\btoys?\b|\bplayset\b/i, "Toy"],
    [/\bstickers?\b/i, "Stickers"],
    [/\bballoons?\b/i, "Balloons"],

    // Kitchenware / tabletop
    [/\bcookware\b|\bpots? and pans?\b|\bfrying pans?\b|\bskillets?\b/i, "Cookware"],
    [/\bcutting boards?\b/i, "Cutting board"],
    [/\bknife\b|\bknives\b/i, "Knives"],
    [/\butensils?\b|\bsilverware\b|\bflatware\b|\bcutlery\b/i, "Utensils"],
    [/\bplates?\b/i, "Plates"],
    [/\bbowls?\b/i, "Bowls"],
    [/\bmugs?\b/i, "Mug"],
    [/\bcups?\b|\btumblers?\b/i, "Cup"],
    [/\bdrinking straws?\b|\bstraws\b/i, "Straws"],
    [/\b(?:food )?containers?\b/i, "Food containers"],
    [/\blunch ?box\b|\bbento\b/i, "Lunch box"],

    // Office / school
    [/\bnotebooks?\b|\bnotepads?\b/i, "Notebook"],
    [/\bpens?\b/i, "Pens"],
    [/\bpencils?\b/i, "Pencils"],
    [/\bmarkers?\b|\bhighlighters?\b/i, "Markers"],
    [/\bfolders?\b/i, "Folders"],
    [/\bprinter paper\b|\bcopy paper\b/i, "Printer paper"],
    [/\btape\b/i, "Tape"],
    [/\bglue\b/i, "Glue"],
    [/\bscissors\b/i, "Scissors"],

    // Tools / outdoor / garden
    [/\bdrill\b/i, "Drill"],
    [/\bscrewdrivers?\b/i, "Screwdriver"],
    [/\bhammer\b/i, "Hammer"],
    [/\bwrench\b|\bpliers?\b/i, "Wrench"],
    [/\btool (?:kit|set|box)\b|\btools\b/i, "Tools"],
    [/\b(?:garden|gardening|plant|flower) (?:seeds?|tools?|kit|supplies)\b|\bseeds?\b/i, "Gardening"],
    [/\bflashlight\b|\bflashlights?\b/i, "Flashlight"],
    [/\bcooler\b/i, "Cooler"],
    [/\bgrill\b|\bbarbecue\b/i, "Grill"],

    // Misc common
    [/\b(?:yoga|exercise) mat\b|\bworkout\b/i, "Exercise mat"],
    [/\bdumbbells?\b|\bkettlebell\b/i, "Weights"],
    [/\bresistance bands?\b/i, "Resistance bands"],
    [/\bwater filter\b|\bfilter replacement\b/i, "Filter"],
  ];

  // Generic cleanup shared by rule matching and the fallback extractor:
  // keep the product-head part of the title, drop parenthetical specs and
  // "with/for/including…" tails.
  function titleCore(title) {
    let s = String(title == null ? "" : title).trim();
    if (!s) return "";
    s = s.split("|")[0].split("...")[0];
    s = s.replace(/\s*(?:—|–|•|·)\s*/g, " - ").split(" - ")[0];
    s = s.replace(/\([^)]*\)/g, " ").replace(/\[[^\]]*\]/g, " ");
    s = s.split(/,|\bwith\b|\bfor\b|\bfeaturing\b|\bincluding\b|\bplus\b/i)[0];
    return s.replace(/\s+/g, " ").trim();
  }

  // Words that never identify *what* a product is. Kept small and generic so
  // unknown products still fall through to their real head noun.
  const TITLE_NOISE_WORDS = new Set([
    // articles / prepositions / conjunctions
    "the", "a", "an", "and", "or", "of", "in", "on", "to", "by", "from", "at",
    "as", "is", "are", "it", "this", "that", "these", "those", "your", "my",
    "our", "you", "per", "into", "out", "up", "off", "not", "no", "only", "also",
    // people / marketing modifiers
    "womens", "women", "womans", "mens", "men", "unisex", "girls", "girl", "boys",
    "boy", "kids", "kid", "baby", "babies", "toddler", "adult", "adults",
    "oversized", "oversize", "plus", "slim", "regular", "classic", "modern",
    "cute", "stylish", "trendy", "fashion", "fashionable", "casual", "comfy",
    "comfortable", "soft", "lightweight", "breathable", "durable", "premium",
    "quality", "best", "new", "latest", "updated", "improved", "portable",
    "deluxe", "edition", "professional", "heavy", "duty", "extra", "large",
    "small", "medium", "mini", "big", "compact",
    // filler nouns / SEO tail words
    "clothes", "clothing", "apparel", "outfit", "outfits", "wear", "wears",
    "style", "styles", "look", "looks", "collection", "holiday", "holidays",
    "xmas", "party", "parties", "travel", "airport", "vacation", "fall",
    "winter", "summer", "spring", "season", "seasonal", "decor", "decoration",
    "decorations", "supplies", "supply", "accessories", "accessory", "set",
    "sets", "pack", "packs", "multipack", "multi", "bundle", "combo", "piece",
    "pieces", "pcs", "count", "ct", "size", "color", "colors", "colour",
    // colors / common materials
    "black", "white", "gray", "grey", "blue", "red", "green", "pink", "brown",
    "beige", "purple", "yellow", "orange", "ivory", "navy", "khaki", "clear",
    "transparent", "cotton", "polyester", "wool", "leather", "stainless",
    "steel", "plastic", "wooden", "wood", "silicone", "metal", "glass",
    "ceramic", "fabric",
  ]);

  // Product specs / quantities that shouldn't be part of a label:
  // "12 oz", "100 Pcs", "24000mAh", "6 ft", "2-pack", "Size 10".
  const TITLE_SPEC_RE = /\b(?:\d+(?:\.\d+)?\s*(?:fl\.?\s*oz|oz|ml|l|lb|lbs|g|kg|cm|mm|m|ft|in|inch|inches|pcs?|pieces?|count|ct|packs?|pairs?|volts?|watts?|mah|gb|tb|mb|a|v|w)\b|\d+(?:\.\d+)?)/gi;

  function summarizeTitle(title) {
    const s = titleCore(title);
    if (!s) return null;
    for (const [re, label] of TITLE_CATEGORY_RULES) {
      if (re.test(s)) return label;
    }
    return null;
  }

  // Fallback when no category rule matched: extract the product's head noun
  // phrase from the cleaned title (last content noun + one modifier when it
  // reads as a compound product name, e.g. "Straw Lid", "Power Bank").
  function fallbackHeadTitle(title) {
    const s = titleCore(title);
    if (!s) return null;

    const tokens = s
      .replace(TITLE_SPEC_RE, " ")
      .replace(/[|/\\]+/g, " ")
      .split(/\s+/)
      .filter(Boolean);

    const words = [];
    for (const tok of tokens) {
      const bare = tok.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, "");
      if (!bare || bare.length <= 1) continue;
      if (TITLE_NOISE_WORDS.has(bare)) continue;
      // Skip model-code-ish all-caps tokens (e.g. "XYZ", "B0XYZ123") unless
      // they are a useful known acronym.
      const alpha = tok.replace(/[^A-Za-z]/g, "");
      if (alpha.length >= 2 && alpha.length <= 5 && alpha === alpha.toUpperCase() &&
          !["USB", "LED", "RGB", "TV", "PC", "HD", "XL"].includes(alpha)) {
        continue;
      }
      words.push(tok.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, ""));
    }

    let phrase = "";
    if (words.length) {
      const head = words[words.length - 1];
      phrase = head;
      if (words.length >= 2) {
        const prev = words[words.length - 2];
        const candidate = `${prev} ${head}`;
        // Don't sweep up what is probably the brand when there are several
        // content words and the candidate starts with the very first one.
        const prevIsLikelyBrand = words.length >= 3 && prev === words[0];
        if (candidate.length <= 24 && !prevIsLikelyBrand) phrase = candidate;
      }
    }
    if (!phrase) {
      // Nothing usable after filtering — keep the old truncated-core behavior.
      if (s.length <= 40) return s;
      const cut = s.slice(0, 40);
      const sp = cut.lastIndexOf(" ");
      return (sp > 15 ? cut.slice(0, sp) : cut).replace(/[\s,;:\-]+$/, "").trim();
    }
    phrase = phrase.slice(0, 32).trim();
    return phrase.charAt(0).toUpperCase() + phrase.slice(1);
  }

  // ---------- staged change output (shared by popup + background pipeline) ----------

  // New untitled Amazon transactions that the pipeline should match/hunt for:
  // unassigned, merchant exactly "Amazon" (no "Amazon - ..." / "Amazon Prime" etc.).
  function newAmazonTargets(bodyOrArray, opts) {
    return normalizeEdTransactions(bodyOrArray, opts).filter(
      (t) => t.isUnassigned && t.isPlainAmazon && !t.alreadyNamed
    );
  }

  function orderUrlFor(match, orders) {
    const id = match && match.orderId;
    if (!id) return null;
    const stored = orders && orders[id] && orders[id].href;
    if (stored && /^https:\/\/(www\.)?amazon\.com\//i.test(stored)) return stored;
    return `https://www.amazon.com/gp/your-account/order-details?orderID=${encodeURIComponent(id)}`;
  }

  const NOTE_SNIPPET_CHARS = 40;

  // Short human label for one item title ("Blazer", "Paper towels", or a
  // truncated cleaned head phrase when no category rule matches).
  function shortLabelForTitle(title) {
    if (!title) return null;
    const t = String(title).replace(/\s+/g, " ").trim();
    if (!t) return null;
    return summarizeTitle(t) || fallbackHeadTitle(t) || t;
  }

  // Join the short labels of the selected order items, e.g. "Gift card + Blazer".
  function combinedLabelForTitles(titles) {
    const arr = Array.isArray(titles) ? titles : [];
    const labels = [];
    for (const t of arr) {
      const label = shortLabelForTitle(t);
      if (label && !labels.includes(label)) labels.push(label);
    }
    return labels.length ? labels.join(" + ") : null;
  }

  // The titles chosen for a match: explicit multi-select first, then legacy
  // single-choice (titles[0]), never empty when titles exist.
  function selectedTitlesFor(match) {
    if (!match) return [];
    const all = Array.isArray(match.titles) ? match.titles : [];
    if (Array.isArray(match.selectedTitles) && match.selectedTitles.length) {
      const valid = match.selectedTitles.filter((t) => all.includes(t));
      if (valid.length) return valid;
    }
    return all.length ? [all[0]] : [];
  }

  // Suggest which items of an order most likely make up one charge. Amazon
  // charges usually equal an item subset either exactly or plus sales tax.
  // Returns the best subset of index positions (aligned with `items`), or null
  // when no confident match exists.
  //   items: [{ title, price, priceCents }]
  //   amountCents: signed transaction amount (abs is used)
  function suggestItemsForCharge(items, amountCents) {
    const arr = Array.isArray(items) ? items : [];
    const target = Math.round(Math.abs(Number(amountCents)));
    if (!arr.length || !isFinite(target) || target <= 0) return null;

    const priced = [];
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i];
      const cents = it && it.priceCents != null && isFinite(Number(it.priceCents))
        ? Math.round(Number(it.priceCents))
        : null;
      if (cents != null && cents > 0) priced.push({ index: i, cents });
    }
    if (!priced.length || priced.length > 16) return null;

    const n = priced.length;
    let bestExact = null;
    let bestTax = null;
    for (let mask = 1; mask < (1 << n); mask++) {
      let sum = 0;
      let count = 0;
      const indices = [];
      for (let b = 0; b < n; b++) {
        if (mask & (1 << b)) {
          sum += priced[b].cents;
          count++;
          indices.push(priced[b].index);
        }
      }
      if (sum > target) continue;

      if (sum === target) {
        const cand = {
          indices,
          subtotalCents: sum,
          taxCents: 0,
          taxRate: 0,
          exact: true,
          confidence: 1,
          _count: count,
          _all: count === n,
        };
        if (
          !bestExact ||
          (cand._all && !bestExact._all) ||
          (cand._all === bestExact._all && cand._count < bestExact._count)
        ) {
          bestExact = cand;
        }
        continue;
      }

      const diff = target - sum;
      const rate = diff / sum;
      // Accept a plausible sales-tax (or small shipping) difference.
      if (rate < 0.01 || rate > 0.15) continue;
      const typical = rate >= 0.03 && rate <= 0.13;
      const cand = {
        indices,
        subtotalCents: sum,
        taxCents: diff,
        taxRate: Math.round(rate * 10000) / 10000,
        exact: false,
        confidence: typical ? 0.85 : 0.6,
        _count: count,
        _typical: typical,
      };
      if (
        !bestTax ||
        (cand._typical && !bestTax._typical) ||
        (cand._typical === bestTax._typical &&
          (cand.subtotalCents > bestTax.subtotalCents ||
            (cand.subtotalCents === bestTax.subtotalCents && cand._count > bestTax._count)))
      ) {
        bestTax = cand;
      }
    }

    const pick = bestExact || bestTax;
    if (!pick) return null;
    const out = { ...pick };
    delete out._count;
    delete out._all;
    delete out._typical;
    out.indices = out.indices.slice().sort((a, b) => a - b);
    return out;
  }

  // Description for selected item titles: "<prefix>Gift card + Blazer" for a
  // multi-item selection; existing single-item behavior otherwise.
  function proposedDescriptionForTitles(titles, descriptionPrefix) {
    const arr = Array.isArray(titles) ? titles.filter(Boolean) : [];
    if (!arr.length) return null;
    const label = arr.length === 1 ? shortLabelForTitle(arr[0]) : combinedLabelForTitles(arr);
    if (!label) return null;
    const prefix =
      descriptionPrefix === undefined || descriptionPrefix === null
        ? DEFAULT_DESCRIPTION_PREFIX
        : String(descriptionPrefix);
    return `${prefix}${label}`;
  }

  // Note first-line snippet: first 40 chars of the full title for a single
  // selected item (existing behavior), or the combined short labels when the
  // charge covers multiple selected items.
  function noteSnippetForTitles(titles) {
    const arr = Array.isArray(titles) ? titles.filter(Boolean) : [];
    if (!arr.length) return null;
    let s;
    if (arr.length === 1) {
      s = String(arr[0]).replace(/\s+/g, " ").trim();
    } else {
      s = combinedLabelForTitles(arr);
    }
    if (!s) return null;
    return s.slice(0, NOTE_SNIPPET_CHARS).trim();
  }

  // First 40 chars of the matched item title(s), used as the human-readable
  // first line of the EveryDollar transaction note.
  function noteSnippetFor(match) {
    return noteSnippetForTitles(selectedTitlesFor(match));
  }

  // Staged note format: item-title snippet on the first line, order link underneath.
  function noteFor(match, orders) {
    const url = orderUrlFor(match, orders);
    if (!url) return null;
    const snippet = noteSnippetFor(match);
    return snippet ? `${snippet}\n${url}` : url;
  }

  // Apply saved per-order item-title choices (legacy single-choice dropdown):
  // the chosen title is moved to index 0 so it becomes the default selection.
  // choices: { [orderId]: fullTitle }. Returns the same result object (mutated).
  function applyOrderTitleChoices(res, choices) {
    if (!res || !Array.isArray(res.proposals) || !choices) return res;
    for (const p of res.proposals) {
      const m = p && p.match;
      if (!m || !m.orderId || !Array.isArray(m.titles) || m.titles.length < 2) continue;
      const chosen = choices[m.orderId];
      if (!chosen) continue;
      const idx = m.titles.indexOf(chosen);
      if (idx > 0) {
        const next = m.titles.slice();
        next.splice(idx, 1);
        next.unshift(chosen);
        m.titles = next;
      }
    }
    return res;
  }

  // Apply saved per-transaction multi-item selections (title list per txnId).
  // choices: { [txnId]: string[] }. Sets match.selectedTitles in stored order.
  function applyItemChoices(res, choices) {
    if (!res || !Array.isArray(res.proposals) || !choices) return res;
    for (const p of res.proposals) {
      const m = p && p.match;
      if (!m || !Array.isArray(m.titles) || !m.titles.length) continue;
      const chosen = choices[p.txnId];
      if (!Array.isArray(chosen) || !chosen.length) continue;
      const valid = m.titles.filter((t) => chosen.includes(t));
      if (valid.length) m.selectedTitles = valid;
    }
    return res;
  }

  // Flatten EveryDollar getBudgetByDate body into a pickable budget-line list.
  function extractBudgetItems(budgetBody) {
    const b = budgetBody && typeof budgetBody === "object" ? budgetBody : null;
    if (!b || !Array.isArray(b.groups)) return { budgetId: null, month: null, items: [] };
    const items = [];
    for (const g of b.groups) {
      for (const it of (g && g.budgetItems) || []) {
        if (!it || !it.id) continue;
        items.push({
          id: it.id,
          label: it.label || "(unnamed)",
          group: g.label || "",
          type: it.type || null,
        });
      }
    }
    return {
      budgetId: b.id || null,
      month: typeof b.date === "string" ? b.date.slice(0, 7) : null,
      items,
    };
  }

  // Build the single-allocation object EveryDollar expects when categorising an
  // unassigned transaction to one budget line item (full amount, `whole: true`).
  function allocationFor({ txnId, date, amountCents, merchant, item }) {
    if (!item || !item.id) return null;
    return {
      amount: amountCents,
      budgetId: item.budgetId || null,
      budgetItemId: item.id,
      date,
      label: item.label || null,
      merchant: merchant || null,
      transactionId: `urn:everydollar:budget:transaction:${txnId}`,
      whole: true,
    };
  }

  function proposedDescriptionFor(p, descriptionPrefix) {
    const m = p && p.match;
    if (!m || m.kind !== "product") return null;
    return proposedDescriptionForTitles(selectedTitlesFor(m), descriptionPrefix);
  }

  function buildStagedOutput(m, meta) {
    const res = m.res;
    const all = res.proposals || [];
    const proposed = all.filter((p) => p.status === "proposed");
    const review = all.filter((p) => p.status === "needs_review");
    const unmatched = all.filter((p) => p.status === "unmatched");
    const skipped = all.filter((p) => p.status === "skipped_allocated");
    const skippedAlready = all.filter((p) => p.status === "skipped_already_matched");
    const skippedNotTarget = all.filter((p) => p.status === "skipped_not_target");

    const staged = [];
    const noItemTitle = [];
    for (const p of proposed) {
      const mt = p.match || {};
      const descriptionPrefix = meta && meta.descriptionPrefix;
      const desc = proposedDescriptionFor(p, descriptionPrefix);
      const note = noteFor(mt, m.orders);
      const entry = {
        action: "update_transaction",
        executed: false,
        txnId: p.txnId,
        date: p.date,
        amountCents: p.amountCents,
        isRefund: !!p.isRefund,
        before: { merchant: p.merchant },
        after: desc
          ? {
              merchant: desc,
              note,
              allocation: "(unchanged)",
            }
          : null,
        proposedDescription: desc,
        proposedNote: note,
        noteSnippet: noteSnippetFor(mt),
        titleFull: (selectedTitlesFor(mt)[0] || null),
        selectedTitles: selectedTitlesFor(mt),
        items: mt.items || [],
        match: {
          orderId: mt.orderId || null,
          chargeIds: mt.chargeIds || null,
          amazonDate: mt.amazonDate || null,
          amazonAmountCents: mt.amazonAmountCents != null ? mt.amazonAmountCents : null,
          amazonStatus: mt.amazonStatus || null,
          kind: mt.kind || null,
          dateDeltaDays: mt.dateDeltaDays != null ? mt.dateDeltaDays : null,
          titles: mt.titles || [],
          items: mt.items || [],
          selectedTitles: selectedTitlesFor(mt),
          placedDate: mt.placedDate || null,
        },
        confidence: p.confidence,
        reasons: p.reasons || [],
      };
      if (desc) staged.push(entry);
      else noItemTitle.push(entry);
    }

    const slim = (p) => ({
      txnId: p.txnId,
      date: p.date,
      merchant: p.merchant,
      amountCents: p.amountCents,
      isRefund: !!p.isRefund,
      confidence: p.confidence || 0,
      reasons: p.reasons || [],
      match: p.match || null,
    });

    const tb = (m.edData && m.edData.transactions && m.edData.transactions.body) || {};
    return {
      generatedAt: new Date().toISOString(),
      mode: "dry-run",
      writesPerformed: 0,
      note:
        "Preview only — nothing was written to EveryDollar. 'staged' lists the exact transaction updates " +
        "M2 would perform: merchant/description becomes '<prefix><short item title>'; note becomes the " +
        "first 40 characters of the item title on line 1, then the Amazon order link on line 2 (for " +
        "lookup); allocation is left unchanged (allocation comes with the M3 classifier). " +
        "'needsReview', 'unmatched' and 'noItemTitle' would be left untouched.",
      inputs: {
        amazonPaymentsScan: {
          capturedAt: (m.scan && m.scan.capturedAt) || null,
          href: (m.scan && m.scan.href) || null,
          rows: (m.scan && m.scan.paymentsRows ? m.scan.paymentsRows.length : 0),
          loadHistoryBackTo: (m.scan && m.scan.minDate) || null,
          scroll: (m.scan && m.scan.scroll) || null,
          scanErrors: (m.scan && m.scan.errors) || [],
          rescannedThisRun: !!(meta && meta.amazonRescanned),
          skipped: !!(meta && meta.amazonScanSkipped),
          skippedReason: (meta && meta.amazonScanSkippedReason) || null,
          targets: (m.scan && m.scan.targets) || null,
        },
        everyDollarProbe: {
          capturedAt: (m.edData && m.edData.capturedAt) || null,
          href: (m.edData && m.edData.href) || null,
          range: { startDate: tb.startDate || null, endDate: tb.endDate || null },
          refreshedThisRun: !!(meta && meta.edRefreshed),
        },
        scannedFreshThisRun: !!(meta && meta.amazonRescanned && meta.edRefreshed),
        dateWindowDays: (meta && meta.dateWindowDays) || 10,
      },
      targets: m.targets || null,
      counts: {
        newAmazonTargets: proposed.length + review.length + unmatched.length,
        unassignedAmazonTxns: proposed.length + review.length + unmatched.length,
        matched: proposed.length,
        stagedWrites: staged.length,
        noItemTitle: noItemTitle.length,
        needsReview: review.length,
        unmatched: unmatched.length,
        skippedAllocated: skipped.length,
        skippedAlreadyMatched: skippedAlready.length,
        skippedNotTarget: skippedNotTarget.length,
        chargesConsumed: res.consumedChargeIds ? res.consumedChargeIds.length : 0,
      },
      staged,
      noItemTitle,
      needsReview: review.map(slim),
      unmatched: unmatched.map(slim),
      skippedAllocated: skipped.map(slim),
      skippedAlreadyMatched: skippedAlready.map(slim),
      skippedNotTarget: skippedNotTarget.map(slim),
      orders: m.orders || {},
    };
  }

  return {
    DEFAULT_DATE_WINDOW_DAYS,
    HARD_DATE_WINDOW_DAYS,
    HIGH_CONFIDENCE,
    DEFAULT_DESCRIPTION_PREFIX,
    ORDER_TITLES_VERSION,
    parseAmazonDate,
    parseAmazonMoney,
    dayNumber,
    dateDiffDays,
    isAmazonMerchant,
    chargeKind,
    normalizeAmazonCharges,
    normalizeEdTransactions,
    groupCharges,
    matchTransactions,
    summarizeTitle,
    fallbackHeadTitle,
    newAmazonTargets,
    orderUrlFor,
    NOTE_SNIPPET_CHARS,
    noteSnippetFor,
    noteSnippetForTitles,
    noteFor,
    shortLabelForTitle,
    combinedLabelForTitles,
    selectedTitlesFor,
    suggestItemsForCharge,
    applyOrderTitleChoices,
    applyItemChoices,
    extractBudgetItems,
    allocationFor,
    proposedDescriptionForTitles,
    proposedDescriptionFor,
    buildStagedOutput,
  };
});
