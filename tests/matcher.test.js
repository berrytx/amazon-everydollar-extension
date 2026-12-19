// Node unit tests for extension/src/matcher.js (M1.5 dry-run).
// Run: node tests/matcher.test.js
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const M = require("../extension/src/matcher.js");

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  ok  " + name);
  } catch (e) {
    failures.push({ name, e });
    console.log("FAIL  " + name + "\n      " + (e && e.message));
  }
}

// ---------- helpers ----------

function loadFixtures() {
  const scan = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "amazon-scan-nov-dec2026.payments.json"), "utf8"));
  const edExtract = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "m0-probe-dec2026.extract.json"), "utf8"));
  // Convert the trimmed fixture rows (arrays with transactionsColumns) to API-shaped objects.
  const cols = edExtract.transactionsColumns;
  const txns = edExtract.transactions.map((row) => {
    const o = {};
    cols.forEach((c, i) => (o[c] = row[i]));
    return {
      id: o.id,
      date: o.date,
      merchant: o.merchant,
      amount: o.amount,
      deletedAt: o.deletedAt,
      allocations: o.allocatedTo ? [{ label: o.allocatedTo, whole: true }] : [],
      note: o.note,
    };
  });
  return { scan, edExtract, txns };
}

// ---------- tests ----------

const { scan, edExtract, txns } = loadFixtures();

test("parseAmazonDate converts row dates to ISO", () => {
  assert.strictEqual(M.parseAmazonDate("Dec 16, 2026"), "2026-12-16");
  assert.strictEqual(M.parseAmazonDate("Nov 15, 2026"), "2026-11-15");
  assert.strictEqual(M.parseAmazonDate("Sept 5, 2026"), "2026-09-05");
  assert.strictEqual(M.parseAmazonDate("2026-12-01"), "2026-12-01");
  assert.strictEqual(M.parseAmazonDate("nonsense"), null);
});

test("parseAmazonMoney parses signed dollar strings to cents", () => {
  assert.strictEqual(M.parseAmazonMoney("-$13.00"), -1300);
  assert.strictEqual(M.parseAmazonMoney("+$20.55"), 2055);
  assert.strictEqual(M.parseAmazonMoney("$1,234.56"), 123456);
  assert.strictEqual(M.parseAmazonMoney("-$1,001.05"), -100105);
  assert.strictEqual(M.parseAmazonMoney("junk"), null);
});

test("chargeKind flags Prime / Prime Video / product", () => {
  assert.strictEqual(M.chargeKind({ orderId: "D01-9000001-9000001", text: "D01-... Visa Order #D01-9000001-9000001 -$150.47 Charged" }), "prime");
  assert.strictEqual(M.chargeKind({ orderId: "D01-9000002-9000002", text: "Ad free for PrimeVideo Visa -$5.40 Charged" }), "prime_video");
  assert.strictEqual(M.chargeKind({ orderId: "111-1111111-1111111", text: "AMZN Mktp US -$10.00 Charged" }), "product");
});

test("normalizeAmazonCharges keeps all 60 fixture rows with unique ids", () => {
  const charges = M.normalizeAmazonCharges(scan);
  assert.strictEqual(charges.length, 60);
  const ids = new Set(charges.map((c) => c.id));
  assert.strictEqual(ids.size, 60);
  // the 4 identical refunds are distinct charges
  const refunds = charges.filter((c) => c.status === "refunded");
  assert.strictEqual(refunds.length, 4);
  assert.strictEqual(new Set(refunds.map((r) => r.id)).size, 4);
  // net amount matches the scan total (-5173.96)
  const net = charges.reduce((s, c) => s + c.amountCents, 0);
  assert.strictEqual(net, -517396);
  // every charge has an orderId in this fixture
  assert.strictEqual(charges.filter((c) => !c.orderId).length, 0);
});

test("normalizeEdTransactions filters tombstones and non-Amazon rows", () => {
  const norm = M.normalizeEdTransactions(txns);
  // 46 fixture rows: 13 tombstones + 33 non-deleted rows, of which 31 are Amazon merchants
  // (Amazon / Amazon - ... / Amazon Prime / Prime Video Channels are not all 'amazon' by name)
  assert.ok(norm.length >= 30, "expected >=30 amazon rows, got " + norm.length);
  assert.ok(norm.every((t) => t.merchant.toLowerCase().includes("amazon")));
  assert.ok(norm.every((t) => t.allocations !== undefined));
  // allocated rows carry isUnassigned=false; plain unassigned rows true
  const unassigned = norm.filter((t) => t.isUnassigned);
  assert.ok(unassigned.length >= 16);
  const assigned = norm.filter((t) => !t.isUnassigned);
  assert.ok(assigned.length >= 15);
  // tombstone row id never present
  assert.ok(!norm.some((t) => t.id === txns[0].id));
});

test("dry-run on Dec 2026 fixtures: every new unassigned 'Amazon' row gets a match", () => {
  const charges = M.normalizeAmazonCharges(scan);
  const transactions = M.normalizeEdTransactions(txns);
  const res = M.matchTransactions({ transactions, charges, dateWindowDays: 10 });

  // 16 unassigned Amazon-merchant rows in Dec fixture, minus 2 already-named
  // ("Amazon - Christmas tree pin game", "Amazon - makeup mirror") -> 14 targets.
  const unassigned = res.proposals.filter(
    (p) => p.status !== "skipped_allocated" && p.status !== "skipped_already_matched" &&
      p.status !== "skipped_not_target"
  );
  assert.strictEqual(unassigned.length, 14, "14 new plain-'Amazon' rows in Dec fixture");
  const alreadyNamed = res.proposals.filter((p) => p.status === "skipped_already_matched");
  assert.strictEqual(alreadyNamed.length, 2);
  assert.ok(alreadyNamed.every((p) => p.amountCents === -6060 || p.amountCents === -1946));

  const unmatched = unassigned.filter((p) => p.status === "unmatched");
  assert.deepStrictEqual(unmatched.map((p) => [p.date, p.amountCents, p.merchant]), []);

  const proposed = unassigned.filter((p) => p.status === "proposed");
  const review = unassigned.filter((p) => p.status === "needs_review");
  // 10 plain unassigned charges + 4 refunds
  assert.strictEqual(proposed.length + review.length, 14);
  // all 4 identical refunds are proposed and consume 4 distinct charge ids
  const refundOrderId = scan.paymentsRows.find((r) => r.status === "refunded").orderId;
  const refundProps = unassigned.filter((p) => p.amountCents === 4110);
  assert.strictEqual(refundProps.length, 4);
  assert.ok(refundProps.every((p) => p.match && p.match.orderId === refundOrderId));
  assert.strictEqual(new Set(refundProps.map((p) => p.match.chargeId)).size, 4);
  // every match has an orderId
  assert.ok(unassigned.every((p) => p.match && p.match.orderId));
  // the correct order for -$411.20 on 2026-12-14 (Amazon charged Dec 13; another candidate Nov 24 is 20d away)
  const p2056 = unassigned.find((p) => p.amountCents === -4112 && p.date === "2026-12-14");
  const expected2056 = M.normalizeAmazonCharges(scan).find((c) => c.amountCents === -4112 && c.date === "2026-12-13");
  assert.ok(expected2056, "fixture has the matching Dec 13 charge");
  assert.strictEqual(p2056.match.orderId, expected2056.orderId);
  assert.strictEqual(p2056.match.amazonDate, "2026-12-13");
  assert.strictEqual(p2056.status, "proposed");
  // no consumed charge used twice across all proposals
  const used = res.proposals.filter((p) => p.match).flatMap((p) => p.match.chargeIds);
  assert.strictEqual(new Set(used).size, used.length);
  // high-confidence count
  console.log(`      [dry-run] proposed=${proposed.length} needs_review=${review.length} unmatched=0 consumed=${res.consumedChargeIds.length}`);
  for (const p of review) console.log(`      [review] ${p.date} ${p.amountCents} ${p.merchant} — ${p.reasons.join("; ")}`);
});

test("newAmazonTargets only returns unassigned plain 'Amazon' rows", () => {
  const targets = M.newAmazonTargets(txns);
  assert.strictEqual(targets.length, 14);
  assert.ok(targets.every((t) => t.merchant === "Amazon" && t.isUnassigned && !t.alreadyNamed));
  // "Amazon - ...", "Amazon Prime", allocated rows, tombstones all excluded
  assert.ok(!targets.some((t) => /^amazon\s*[-–—]/i.test(t.merchant)));
  assert.ok(!targets.some((t) => /^amazon prime/i.test(t.merchant)));
  assert.ok(!targets.some((t) => t.allocations.length));
});

test("already-named Amazon rows and non-plain Amazon merchants are skipped", () => {
  const transactions = M.normalizeEdTransactions([
    { id: "t1", date: "2026-12-10", merchant: "Amazon - socks", amount: -3000, deletedAt: null, allocations: [] },
    { id: "t2", date: "2026-12-10", merchant: "Amazon Prime", amount: -15000, deletedAt: null, allocations: [] },
    { id: "t3", date: "2026-12-10", merchant: "Amazon", amount: -2000, deletedAt: null, allocations: [] },
  ]);
  const charges = [
    { id: "c1", date: "2026-12-10", amountCents: -3000, orderId: "111-0000006-0000006", status: "charged", kind: "product", text: "" },
    { id: "c2", date: "2026-12-10", amountCents: -15000, orderId: "D01-0000006-0000006", status: "charged", kind: "prime", text: "" },
    { id: "c3", date: "2026-12-10", amountCents: -2000, orderId: "111-0000007-0000007", status: "charged", kind: "product", text: "" },
  ];
  const res = M.matchTransactions({ transactions, charges });
  const byId = Object.fromEntries(res.proposals.map((p) => [p.txnId, p]));
  assert.strictEqual(byId.t1.status, "skipped_already_matched");
  assert.strictEqual(byId.t2.status, "skipped_not_target");
  assert.strictEqual(byId.t3.status, "proposed");
  // skipped rows do not consume their Amazon charge
  assert.strictEqual(res.consumedChargeIds.length, 1);
});

test("already-allocated Amazon rows are skipped, never re-proposed", () => {
  const charges = M.normalizeAmazonCharges(scan);
  const transactions = M.normalizeEdTransactions(txns);
  const res = M.matchTransactions({ transactions, charges });
  const skipped = res.proposals.filter((p) => p.status === "skipped_allocated");
  assert.ok(skipped.length >= 15);
  // allocated Prime charge (scaled fixture amount) must still be unconsumed/available
  assert.ok(!res.consumedChargeIds.some((id) => id.includes("|-30094|")));
  // an allocated transaction's order must not be consumed by it
  const allocatedIds = skipped.map((p) => p.txnId);
  assert.ok(allocatedIds.length > 0);
});

test("ambiguous same-amount candidates within window -> needs_review, nothing consumed", () => {
  const transactions = [
    { id: "t1", date: "2026-12-10", merchant: "Amazon", amountCents: -5000, allocations: [], isUnassigned: true },
  ];
  const charges = [
    { id: "c1", date: "2026-12-09", amountCents: -5000, orderId: "111-0000001-0000001", status: "charged", kind: "product", text: "" },
    { id: "c2", date: "2026-12-11", amountCents: -5000, orderId: "111-0000002-0000002", status: "charged", kind: "product", text: "" },
  ];
  const res = M.matchTransactions({ transactions, charges });
  assert.strictEqual(res.proposals[0].status, "needs_review");
  assert.strictEqual(res.proposals[0].match, null);
  assert.strictEqual(res.proposals[0].candidates.length, 2);
  assert.strictEqual(res.consumedChargeIds.length, 0);
});

test("candidate only outside preferred window -> needs_review with match", () => {
  const transactions = [
    { id: "t1", date: "2026-12-20", merchant: "Amazon", amountCents: -4200, allocations: [], isUnassigned: true },
  ];
  const charges = [
    { id: "c1", date: "2026-12-05", amountCents: -4200, orderId: "111-0000003-0000003", status: "charged", kind: "product", text: "" },
  ];
  const res = M.matchTransactions({ transactions, charges, dateWindowDays: 10, hardWindowDays: 30 });
  const p = res.proposals[0];
  assert.strictEqual(p.status, "needs_review");
  assert.ok(p.match && p.match.orderId === "111-0000003-0000003");
  assert.ok(p.reasons.some((r) => /outside ±10d/.test(r)));
  // beyond hard window -> unmatched
  const res2 = M.matchTransactions({
    transactions: [{ ...transactions[0], date: "2027-02-20" }],
    charges,
    dateWindowDays: 10,
    hardWindowDays: 30,
  });
  assert.strictEqual(res2.proposals[0].status, "unmatched");
});

test("grouped match (sum of 2 charges) is flagged needs_review", () => {
  const transactions = [
    { id: "t1", date: "2026-12-10", merchant: "Amazon", amountCents: -10000, allocations: [], isUnassigned: true },
  ];
  const charges = [
    { id: "c1", date: "2026-12-09", amountCents: -4000, orderId: "111-0000004-0000004", status: "charged", kind: "product", text: "" },
    { id: "c2", date: "2026-12-09", amountCents: -6000, orderId: "111-0000004-0000004", status: "charged", kind: "product", text: "" },
  ];
  const res = M.matchTransactions({ transactions, charges });
  const p = res.proposals[0];
  assert.strictEqual(p.status, "needs_review");
  assert.strictEqual(p.match.kind, "grouped");
  assert.strictEqual(p.match.chargeIds.length, 2);
  assert.strictEqual(res.consumedChargeIds.length, 2);
});

test("charges are consumed so a second transaction cannot reuse them", () => {
  const transactions = [
    { id: "t1", date: "2026-12-10", merchant: "Amazon", amountCents: -3000, allocations: [], isUnassigned: true },
    { id: "t2", date: "2026-12-11", merchant: "Amazon", amountCents: -3000, allocations: [], isUnassigned: true },
  ];
  const charges = [
    { id: "c1", date: "2026-12-10", amountCents: -3000, orderId: "111-0000005-0000005", status: "charged", kind: "product", text: "" },
  ];
  const res = M.matchTransactions({ transactions, charges });
  const matched = res.proposals.filter((p) => p.match);
  assert.strictEqual(matched.length, 1);
  assert.strictEqual(res.proposals.filter((p) => p.status === "unmatched").length, 1);
});

test("orders enrichment adds titles when provided", () => {
  const transactions = [
    { id: "t1", date: "2026-12-10", merchant: "Amazon", amountCents: -3000, allocations: [], isUnassigned: true },
  ];
  const charges = [
    { id: "c1", date: "2026-12-10", amountCents: -3000, orderId: "111-0000005-0000005", status: "charged", kind: "product", text: "" },
  ];
  const orders = { "111-0000005-0000005": { titles: ["USB-C cable, 2-pack"], placedDate: "December 8, 2026" } };
  const res = M.matchTransactions({ transactions, charges, orders });
  assert.deepStrictEqual(res.proposals[0].match.titles, ["USB-C cable, 2-pack"]);
  assert.strictEqual(res.proposals[0].match.placedDate, "December 8, 2026");
});

test("order items and prices carry through match and staged output", () => {
  const transactions = [
    { id: "t1", date: "2026-12-10", merchant: "Amazon", amountCents: -3246, allocations: [], isUnassigned: true },
  ];
  const charges = [
    { id: "c1", date: "2026-12-10", amountCents: -3246, orderId: "111-0000005-0000005", status: "charged", kind: "product", text: "" },
  ];
  const items = [
    { title: "USB-C cable, 2-pack", price: "$12.99", priceCents: 1299 },
    { title: "Phone case clear", price: "$19.47", priceCents: 1947 },
  ];
  const orders = { "111-0000005-0000005": { titles: items.map((i) => i.title), items, placedDate: "December 8, 2026" } };
  const res = M.matchTransactions({ transactions, charges, orders });
  assert.deepStrictEqual(res.proposals[0].match.items, items);
  const out = M.buildStagedOutput({ res, orders, edData: null, scan: null }, {});
  assert.deepStrictEqual(out.staged[0].items, items);
  assert.deepStrictEqual(out.staged[0].match.items, items);
});

test("summarizeTitle maps long Amazon titles to short categories", () => {
  assert.strictEqual(
    M.summarizeTitle("Bounty Select-A-Size Paper Towels, White, 2 Triple Rolls = 6 Regular Rolls"),
    "Paper towels"
  );
  assert.strictEqual(
    M.summarizeTitle("WANDER No Show Socks Mens 7 Pair...Thin Non Slip Invisible(9-11,black*7) | Thin Low Cut, Premium Cotton"),
    "Socks"
  );
  assert.strictEqual(
    M.summarizeTitle("Gersoniel 100 Pcs Christmas Treat Gift Bags Resealable Snowflake Plastic Sealer Bags with Handles for Xmas Holiday Party Favor Candy Small Gift Wrapping Supplies Decoration"),
    "Gift bags"
  );
  assert.strictEqual(
    M.summarizeTitle("Tinypainter Baby Boy Christmas Santa/Truck Embroidery Romper Jumpsuit"),
    "Romper"
  );
  assert.strictEqual(
    M.summarizeTitle("The Smart Cookie: A Story About Self-Esteem and Feeling Smart (The Food Group)"),
    "Book"
  );
  assert.strictEqual(M.summarizeTitle("Some Unmatched Brand Widget XYZ 3000"), null);
  assert.strictEqual(M.summarizeTitle(""), null);
  // "Sheet" as a quantity/craft paper is not bed linen; "Paper Chain" gets its own label.
  assert.strictEqual(
    M.summarizeTitle(
      '500 Sheet Rainbow Paper Chain Strips and 52 ft Gold Star Garland Set | 3"x8.3" Paper Chain Garland for DIY Craft'
    ),
    "Paper chain"
  );
  assert.strictEqual(M.summarizeTitle("Bedsure Queen Sheets Set, Cooling Bed Sheets"), "Bed sheets");
  assert.strictEqual(M.summarizeTitle("Charmin Ultra Soft Toilet Paper, 12 Mega Rolls"), "Toilet paper");
});

test("suggestItemsForCharge picks exact subset or subtotal plus plausible tax", () => {
  // Example Dec 14 charge: -$44.74 = $11.80 + $28.99 + $3.95 tax (9.7%).
  const items = [
    { title: "Book", price: "$11.80", priceCents: 1180 },
    { title: "Ribbon", price: "$4.98", priceCents: 498 },
    { title: "Snack box", price: "$16.99", priceCents: 1699 },
    { title: "Paper chain garland", price: "$28.99", priceCents: 2899 },
  ];
  const s1 = M.suggestItemsForCharge(items, -4474);
  assert.deepStrictEqual(s1.indices, [0, 3]);
  assert.strictEqual(s1.exact, false);
  assert.strictEqual(s1.subtotalCents, 4079);
  assert.strictEqual(s1.taxCents, 395);
  assert.ok(s1.taxRate > 0.096 && s1.taxRate < 0.097);

  // Exact subset sum (no tax).
  const s2 = M.suggestItemsForCharge(
    [
      { priceCents: 1299 },
      { priceCents: 1947 },
      { priceCents: 500 },
    ],
    -3246
  );
  assert.deepStrictEqual(s2.indices, [0, 1]);
  assert.strictEqual(s2.exact, true);
  assert.strictEqual(s2.taxCents, 0);

  // All items together exact -> select all.
  const s3 = M.suggestItemsForCharge([{ priceCents: 1000 }, { priceCents: 2000 }], -3000);
  assert.deepStrictEqual(s3.indices, [0, 1]);
  assert.strictEqual(s3.exact, true);

  // Implausible difference -> no suggestion.
  assert.strictEqual(M.suggestItemsForCharge([{ priceCents: 500 }, { priceCents: 600 }], -4474), null);
  // Missing prices / empty input -> null.
  assert.strictEqual(M.suggestItemsForCharge([], -4474), null);
  assert.strictEqual(M.suggestItemsForCharge([{ title: "No price" }], -1000), null);
});

test("note = first 40 chars of item title, newline, order link", () => {
  const match = {
    orderId: "111-0000000-0000000",
    titles: [
      "Philips Avent Premium Fast Bottle Warmer with Smart Temperature Control | Milk Warming In As Few As 3 Minutes, Middle-of-the-Night Feeds, Smart Temperature Control, Automatic Shut-Off, Progress Light",
    ],
  };
  const snippet = M.noteSnippetFor(match);
  assert.strictEqual(snippet.length, 40);
  assert.strictEqual(snippet, match.titles[0].slice(0, 40).trim());
  const note = M.noteFor(match, {});
  const lines = note.split("\n");
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(lines[0], snippet);
  assert.strictEqual(
    lines[1],
    "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000000"
  );
  // missing title -> just the link
  assert.strictEqual(
    M.noteFor({ orderId: "111-0000000-0000000" }, {}),
    "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000000"
  );
});

test("buildStagedOutput note carries title snippet + order link", () => {
  const transactions = M.normalizeEdTransactions([
    { id: "t1", date: "2026-12-10", merchant: "Amazon", amountCents: -4325, allocations: [], isUnassigned: true },
  ]);
  const charges = [
    { id: "c1", date: "2026-12-10", amountCents: -4325, orderId: "113-0000006-0000006", status: "charged", kind: "product", text: "" },
  ];
  const orders = {
    "113-0000006-0000006": {
      titles: ["Philips Avent Premium Fast Bottle Warmer with Smart Temperature Control"],
      href: "https://www.amazon.com/gp/your-account/order-details?orderID=113-0000006-0000006",
    },
  };
  const res = M.matchTransactions({ transactions, charges, orders });
  const out = M.buildStagedOutput({ res, orders, edData: null, scan: null }, {});
  assert.strictEqual(out.staged.length, 1);
  assert.strictEqual(out.staged[0].proposedNote.split("\n")[0], "Philips Avent Premium Fast Bottle Warmer");
  assert.strictEqual(out.staged[0].proposedNote.split("\n")[1], orders["113-0000006-0000006"].href);
  assert.strictEqual(out.staged[0].after.note, out.staged[0].proposedNote);
});

test("summarizeTitle handles common household/product titles", () => {
  assert.strictEqual(M.summarizeTitle("Charmin Ultra Soft Toilet Paper, 12 Mega Rolls"), "Toilet paper");
  assert.strictEqual(M.summarizeTitle("Tide Laundry Detergent Liquid, 92 oz"), "Laundry detergent");
  assert.strictEqual(M.summarizeTitle("Dawn Ultra Dish Soap, 3 pack"), "Dish soap");
  assert.strictEqual(M.summarizeTitle("Nike Running Shoes Men White Size 10"), "Shoes");
  assert.strictEqual(M.summarizeTitle("Coffee Maker 12 Cup Programmable"), "Coffee maker");
  assert.strictEqual(M.summarizeTitle("Black+Decker Cordless Drill 20V"), "Drill");
  assert.strictEqual(M.summarizeTitle("Bath Towels Set of 4 Cotton"), "Towel");
});

test("summarizeTitle distinguishes hoodies, sweatshirts, and pullovers", () => {
  assert.strictEqual(
    M.summarizeTitle(
      "Opemiby Womens Mock Neck Sweatshirt Oversized Pullover | Drop Shoulder Lounge Pullover Long Sleeve Tops"
    ),
    "Sweatshirt"
  );
  assert.strictEqual(M.summarizeTitle("Champion Hooded Sweatshirt Mens"), "Hoodie");
  assert.strictEqual(M.summarizeTitle("Some Brand Crewneck Pullover Sweater"), "Sweatshirt");
});

test("fallbackHeadTitle extracts a generic head phrase without a product lexicon", () => {
  // Unmatched products still get a short label from the last content noun
  // plus one modifier ("Hydro Flask Wide Mouth Straw Lid 32 oz" -> "Straw Lid").
  assert.strictEqual(M.summarizeTitle("Hydro Flask Wide Mouth Straw Lid 32 oz"), null);
  assert.strictEqual(M.fallbackHeadTitle("Hydro Flask Wide Mouth Straw Lid 32 oz"), "Straw Lid");
  // Marketing noise, specs, and model numbers are stripped.
  assert.strictEqual(M.fallbackHeadTitle("Acme Whirligig 3000 Deluxe Edition"), "Acme Whirligig");
  assert.strictEqual(M.fallbackHeadTitle("Zorblax 3000 Deluxe Edition"), "Zorblax");
  assert.strictEqual(M.shortLabelForTitle("Hydro Flask Wide Mouth Straw Lid 32 oz"), "Straw Lid");
});

test("applyOrderTitleChoices moves the chosen item title to the front per order", () => {
  const res = {
    proposals: [
      { txnId: "t1", match: { orderId: "O1", titles: ["Puzzle", "Dress", "Shoes"] } },
      { txnId: "t2", match: { orderId: "O2", titles: ["Book", "Pen"] } },
    ],
  };
  M.applyOrderTitleChoices(res, { O1: "Shoes", O2: "NotInList" });
  assert.strictEqual(res.proposals[0].match.titles[0], "Shoes");
  assert.deepStrictEqual(res.proposals[0].match.titles.slice(1), ["Puzzle", "Dress"]);
  assert.strictEqual(res.proposals[1].match.titles[0], "Book");
});

test("multi-item selection combines short labels for description and note", () => {
  const romper = "Tinypainter Baby Boy Christmas Santa/Truck Embroidery Romper Jumpsuit";
  const shoes = "Nike Running Shoes Men White Size 10";
  const titles = [romper, shoes];
  assert.strictEqual(M.proposedDescriptionForTitles([romper]), "Amazon - Romper");
  assert.strictEqual(M.proposedDescriptionForTitles(titles), "Amazon - Romper + Shoes");
  assert.strictEqual(M.proposedDescriptionForTitles([]), null);
  // Repeated category labels are deduped.
  assert.strictEqual(M.combinedLabelForTitles([romper, "Another Cute Romper for Baby"]), "Romper");
  // One selected item keeps the raw-title snippet; multiple use the combined label.
  assert.strictEqual(
    M.noteSnippetFor({ titles, selectedTitles: [romper] }),
    romper.slice(0, 40).trim()
  );
  assert.strictEqual(M.noteSnippetFor({ titles, selectedTitles: titles }), "Romper + Shoes");
  const note = M.noteFor({ orderId: "111-0000009-0000009", titles, selectedTitles: titles }, {});
  assert.strictEqual(note.split("\n")[0], "Romper + Shoes");
  assert.strictEqual(note.split("\n")[1], "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000009-0000009");
});

test("description prefix and date windows are configurable / not hard-coded", () => {
  assert.strictEqual(M.DEFAULT_DESCRIPTION_PREFIX, "Amazon - ");
  assert.strictEqual(M.ORDER_TITLES_VERSION, 5);
  assert.strictEqual(M.proposedDescriptionForTitles(["Nike Running Shoes Men White Size 10"], "AMZ: "), "AMZ: Shoes");
  assert.strictEqual(M.proposedDescriptionForTitles(["Nike Running Shoes Men White Size 10"], ""), "Shoes");
  // A custom prefix marks an EveryDollar row as already named.
  const withCustomPrefix = M.normalizeEdTransactions(
    [{ id: "t1", date: "2026-12-10", merchant: "AMZ: Shoes", amount: -3000, deletedAt: null, allocations: [] }],
    { descriptionPrefix: "AMZ: ", allMerchants: true }
  );
  assert.strictEqual(withCustomPrefix[0].alreadyNamed, true);
  const withDefaultPrefix = M.normalizeEdTransactions(
    [{ id: "t2", date: "2026-12-10", merchant: "AMZ: Shoes", amount: -3000, deletedAt: null, allocations: [] }],
    { descriptionPrefix: "Amazon - ", allMerchants: true }
  );
  assert.strictEqual(withDefaultPrefix[0].alreadyNamed, false);
});

test("applyItemChoices selects multiple titles per transaction and drives staged output", () => {
  const romper = "Tinypainter Baby Boy Christmas Santa/Truck Embroidery Romper Jumpsuit";
  const shoes = "Nike Running Shoes Men White Size 10";
  const book = "The Smart Cookie: A Story About Self-Esteem and Feeling Smart";
  const res = {
    proposals: [
      {
        txnId: "t1",
        status: "proposed",
        date: "2026-12-10",
        amountCents: -8762,
        isRefund: false,
        merchant: "Amazon",
        confidence: 0.95,
        reasons: ["exact amount"],
        match: { orderId: "111-0000010-0000010", kind: "product", titles: [romper, shoes, book] },
      },
      {
        txnId: "t2",
        status: "proposed",
        date: "2026-12-11",
        amountCents: -1000,
        isRefund: false,
        merchant: "Amazon",
        confidence: 0.95,
        reasons: ["exact amount"],
        match: { orderId: "111-0000011-0000011", kind: "product", titles: [book] },
      },
    ],
  };
  // Order of the saved selection is normalized to the order's title order.
  M.applyItemChoices(res, { t1: [shoes, romper], t2: [book], missing: [romper] });
  assert.deepStrictEqual(res.proposals[0].match.selectedTitles, [romper, shoes, book].filter((t) => [shoes, romper].includes(t)));
  assert.deepStrictEqual(res.proposals[1].match.selectedTitles, [book]);
  const out = M.buildStagedOutput({ res, orders: {}, edData: null, scan: null }, {});
  assert.strictEqual(out.staged[0].proposedDescription, "Amazon - Romper + Shoes");
  assert.strictEqual(out.staged[0].proposedNote.split("\n")[0], "Romper + Shoes");
  assert.deepStrictEqual(out.staged[0].selectedTitles, [romper, shoes]);
  assert.strictEqual(out.staged[1].proposedDescription, "Amazon - Book");
  // Txn ids are independent even when they share an order.
  const shared = {
    proposals: [
      { txnId: "t1", match: { orderId: "O1", titles: [romper, shoes] } },
      { txnId: "t2", match: { orderId: "O1", titles: [romper, shoes] } },
    ],
  };
  M.applyItemChoices(shared, { t1: [romper], t2: [shoes] });
  assert.deepStrictEqual(shared.proposals[0].match.selectedTitles, [romper]);
  assert.deepStrictEqual(shared.proposals[1].match.selectedTitles, [shoes]);
});

test("extractBudgetItems flattens budget groups into pickable items", () => {
  const b = {
    id: "budget-1",
    date: "2026-12-01",
    groups: [
      { label: "Gifts", budgetItems: [{ id: "item-1", label: "Gifts", type: "expense" }] },
      { label: "Food", budgetItems: [{ id: "item-2", label: "Groceries", type: "expense" }, { id: "item-3", label: "Eating Out" }] },
    ],
  };
  const r = M.extractBudgetItems(b);
  assert.strictEqual(r.budgetId, "budget-1");
  assert.strictEqual(r.month, "2026-12");
  assert.strictEqual(r.items.length, 3);
  assert.deepStrictEqual(r.items[1], { id: "item-2", label: "Groceries", group: "Food", type: "expense" });
  assert.deepStrictEqual(M.extractBudgetItems(null), { budgetId: null, month: null, items: [] });
});

test("allocationFor builds a single whole allocation for the full amount", () => {
  const a = M.allocationFor({
    txnId: "t1",
    date: "2026-12-10",
    amountCents: -1839,
    merchant: "Amazon - Puzzle",
    item: { id: "item-9", budgetId: "budget-1", label: "Gifts" },
  });
  assert.strictEqual(a.amount, -1839);
  assert.strictEqual(a.budgetItemId, "item-9");
  assert.strictEqual(a.budgetId, "budget-1");
  assert.strictEqual(a.date, "2026-12-10");
  assert.strictEqual(a.label, "Gifts");
  assert.strictEqual(a.merchant, "Amazon - Puzzle");
  assert.strictEqual(a.transactionId, "urn:everydollar:budget:transaction:t1");
  assert.strictEqual(a.whole, true);
  assert.strictEqual(M.allocationFor({ item: null }), null);
});

test("refund rows match positive EveryDollar transactions 1:1 (same naming as charges)", () => {
  const rows = [
    { date: "Dec 09, 2026", money: ["+$20.55"], status: "refunded", orderId: "111-9000123-9000123", text: "AMZN Mktp US Prime Visa Order #111-9000123-9000123 +$20.55 Refunded" },
    { date: "Dec 09, 2026", money: ["+$20.55"], status: "refunded", orderId: "111-9000123-9000123", text: "AMZN Mktp US Prime Visa Order #111-9000123-9000123 +$20.55 Refunded" },
  ];
  const charges = M.normalizeAmazonCharges(rows);
  assert.strictEqual(charges.length, 2);
  assert.ok(charges.every((c) => c.amountCents === 2055 && c.status === "refunded"));
  assert.strictEqual(new Set(charges.map((c) => c.id)).size, 2);
  const transactions = [
    { id: "r1", date: "2026-12-10", merchant: "Amazon", amountCents: 2055, allocations: [], isUnassigned: true },
    { id: "r2", date: "2026-12-11", merchant: "Amazon", amountCents: 2055, allocations: [], isUnassigned: true },
  ];
  const orders = { "111-9000123-9000123": { titles: ["Cotton sheet set"], items: [{ title: "Cotton sheet set", price: "$20.55", priceCents: 2055 }] } };
  const res = M.matchTransactions({ transactions, charges, orders });
  const matched = res.proposals.filter((p) => p.match);
  assert.strictEqual(matched.length, 2);
  assert.ok(matched.every((p) => p.isRefund && p.match.kind === "product" && p.status === "proposed"));
  assert.ok(matched.every((p) => p.match.orderId === "111-9000123-9000123"));
  const out = M.buildStagedOutput({ res, orders, edData: null, scan: null }, {});
  assert.strictEqual(out.staged.length, 2);
  assert.ok(out.staged.every((s) => s.isRefund && /^Amazon - /.test(s.proposedDescription)));
  // A partial refund that equals one item of a multi-item order pre-selects that item.
  const items = [
    { title: "Blue widget", price: "$10.00", priceCents: 1000 },
    { title: "Red gadget", price: "$20.55", priceCents: 2055 },
  ];
  const sug = M.suggestItemsForCharge(items, 2055);
  assert.ok(sug && sug.exact);
  assert.deepStrictEqual(sug.indices, [1]);
});

// ---------- summary ----------

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
