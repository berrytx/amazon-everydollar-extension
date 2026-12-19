// Background service worker — M0 EveryDollar probe + M1 Amazon capture.
// EveryDollar: injects a MAIN-world function that calls the web app's own
// /app/api endpoints with the tab's session cookie + CSRF token (read-only).
// Amazon: injects a MAIN-world DOM scanner that extracts order/charge data
// from an open amazon.com tab, plus a raw HTML dump for parser tuning.
// NO write calls to EveryDollar exist in this file.

importScripts("matcher.js", "stage-pipeline.js");

const ED_MATCH = "https://www.everydollar.com/*";
const AMAZON_MATCHES = ["https://www.amazon.com/*", "https://amazon.com/*"];
const ED_BUDGET_URL = "https://www.everydollar.com/app/budget";
const AMAZON_TX_URL = "https://www.amazon.com/cpe/yourpayments/transactions";
const BG_ORDER_TITLES_VERSION = EDMatcher.ORDER_TITLES_VERSION; // single source: matcher.js

const _bgSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isNoiseOrderTitle(s) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  if (!t) return true;
  if (/^[-+]?\d+(?:\.\d+)?%$/.test(t)) return true;
  if (/^\$/.test(t)) return true;
  if (/^(?:typical|list|was|now|save|you save|price)\b.*\$/i.test(t)) return true;
  if (/\boffers?\s+from\b/i.test(t)) return true;
  if (/^\d+\s*(?:pts|points)$/i.test(t)) return true;
  if (/\btypical\s*:/i.test(t)) return true;
  if (
    /^(?:add to cart|buy again|buy it again|view order(?: details)?|track package|return or replace items|write a product review|leave seller feedback|get product support|archive order|share your thoughts|see personalized recommendations|shop now|learn more|delete|remove)$/i.test(
      t
    )
  )
    return true;
  if (!/[a-z]{3}/i.test(t)) return true;
  return false;
}

function isAmazonTransactionsUrl(url) {
  return /^https:\/\/(www\.)?amazon\.com\/cpe\/yourpayments\/transactions(?:[/?#]|$)/i.test(
    String(url || "")
  );
}

function isEdBudgetUrl(url) {
  return /^https:\/\/www\.everydollar\.com\/app\/budget(?:[/?#]|$)/i.test(String(url || ""));
}

async function findEdTab() {
  const tabs = await chrome.tabs.query({ url: ED_MATCH });
  // Prefer the budget page if multiple ED tabs are open.
  return (
    tabs.find((t) => isEdBudgetUrl(t.url)) ||
    tabs.find((t) => t.url && t.url.includes("/app/")) ||
    tabs[0] ||
    null
  );
}

async function findAmazonTab() {
  const tabs = await chrome.tabs.query({ url: AMAZON_MATCHES });
  if (!tabs.length) return null;
  // Prefer the active tab if it is an Amazon tab, else the most recently accessed one.
  const active = tabs.find((t) => t.active);
  if (active) return active;
  return tabs.slice().sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
}

async function waitForTabLoad(tabId, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < (timeoutMs || 30000)) {
    let t;
    try {
      t = await chrome.tabs.get(tabId);
    } catch (e) {
      throw new Error("tab closed while loading");
    }
    if (t && t.status === "complete") return t;
    await _bgSleep(400);
  }
  throw new Error("timeout waiting for page to load");
}

async function waitForPaymentRows(tabId, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < (timeoutMs || 10000)) {
    try {
      const n = await injectMain(tabId, () => {
        try {
          return document.querySelectorAll(
            'tr, [class*="transaction-row"], [data-testid*="transaction"]'
          ).length;
        } catch {
          return 0;
        }
      });
      if (n > 0) return n;
    } catch {}
    await _bgSleep(600);
  }
  return 0;
}

// Opens the EveryDollar budget page automatically if no usable ED tab is open.
async function ensureEdBudgetTab() {
  const tabs = await chrome.tabs.query({ url: ED_MATCH });
  let tab =
    tabs.find((t) => isEdBudgetUrl(t.url)) ||
    tabs.find((t) => t.url && t.url.includes("/app/"));
  if (tab) return { tab, opened: false };

  tab = await chrome.tabs.create({ url: ED_BUDGET_URL, active: false });
  let loaded = false;
  try {
    tab = await waitForTabLoad(tab.id, 30000);
    loaded = true;
  } catch {}
  if (loaded) await _bgSleep(1500); // let the SPA boot and set window._CSRF
  return { tab, opened: true };
}

// Opens the Amazon Your Payments > Transactions page automatically if it is not
// already open in an Amazon tab.
async function ensureAmazonTransactionsTab() {
  const tabs = await chrome.tabs.query({ url: AMAZON_MATCHES });
  let tab = tabs.find((t) => isAmazonTransactionsUrl(t.url));
  if (tab) return { tab, opened: false };

  // Bring the new page to the front: scrolling / lazy-loading in a background
  // tab can be throttled, and the scan relies on the endless grid loading.
  tab = await chrome.tabs.create({ url: AMAZON_TX_URL, active: true });
  let loaded = false;
  try {
    tab = await waitForTabLoad(tab.id, 45000);
    loaded = true;
  } catch {}
  if (loaded) {
    await _bgSleep(1500);
    await waitForPaymentRows(tab.id, 10000);
    await _bgSleep(500);
  }
  return { tab, opened: true };
}

// Runs in the PAGE's MAIN world (so session cookies + window._CSRF are available).
async function pageProbe({ startDate, endDate }) {
  const out = {
    href: location.href,
    csrfPresent: false,
    csrfSource: null,
    cookieNames: document.cookie ? document.cookie.split(";").map((c) => c.split("=")[0].trim()) : [],
    windowKeysWithCsrf: Object.keys(window).filter((k) => /csrf/i.test(k)),
    errors: [],
  };

  let csrf = null;
  if (typeof window._CSRF === "string" && window._CSRF.length > 0) {
    csrf = window._CSRF;
    out.csrfPresent = true;
    out.csrfSource = "window._CSRF";
  } else {
    // Fallback probes: meta tag, global object
    const meta = document.querySelector('meta[name="csrf-token"], meta[name="csrfToken"]');
    if (meta && meta.content) {
      csrf = meta.content;
      out.csrfPresent = true;
      out.csrfSource = "meta";
    }
  }

  const headers = { Accept: "application/json, text/plain, */*" };
  if (csrf) headers["x-csrf-token"] = csrf;

  async function get(path) {
    try {
      const r = await fetch("/app/api" + path, { headers, credentials: "include" });
      const text = await r.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text.slice(0, 4000);
      }
      return { status: r.status, ok: r.ok, contentType: r.headers.get("content-type"), body };
    } catch (e) {
      return { status: 0, ok: false, error: String(e) };
    }
  }

  out.transactions = await get(
    `/transactions/search/findByDateRange?startDate=${startDate}&endDate=${endDate}`
  );
  out.budget = await get(`/budgets/search/getBudgetByDate?date=${startDate}`);
  out.budgets = await get(`/budgets`);
  return out;
}

// Runs in the EveryDollar tab's MAIN world. Lightweight read of the user's
// actual budget categories for the current month (falls back to the latest
// month that exists in /budgets). Self-contained — serialized/injected.
async function pageBudgetProbe({ date }) {
  const out = { ok: false, date: date || null, status: null, body: null, error: null };
  let csrf = null;
  if (typeof window._CSRF === "string" && window._CSRF.length > 0) csrf = window._CSRF;
  if (!csrf) {
    const meta = document.querySelector('meta[name="csrf-token"], meta[name="csrfToken"]');
    if (meta && meta.content) csrf = meta.content;
  }
  const headers = { Accept: "application/json, text/plain, */*" };
  if (csrf) headers["x-csrf-token"] = csrf;

  async function get(path) {
    try {
      const r = await fetch("/app/api" + path, { headers, credentials: "include" });
      const text = await r.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text.slice(0, 4000);
      }
      return { status: r.status, ok: r.ok, body };
    } catch (e) {
      return { status: 0, ok: false, error: String(e) };
    }
  }

  const hasGroups = (b) =>
    !!(b && typeof b === "object" && Array.isArray(b.groups) && b.groups.length > 0);

  const now = new Date();
  let target =
    date || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
  let res = await get(`/budgets/search/getBudgetByDate?date=${encodeURIComponent(target)}`);

  if (!res.ok || !hasGroups(res.body)) {
    // Current month may not exist yet (or the date was rejected). Look up the
    // latest month present in the user's budget list and try that.
    const all = await get("/budgets");
    const raw = all && all.ok ? all.body : null;
    const be = raw && raw.budgetExistence ? raw.budgetExistence : raw;
    let best = null;
    if (be && typeof be === "object") {
      for (const y of Object.keys(be)) {
        if (!/^\d{4}$/.test(y)) continue;
        const months = be[y];
        if (!months || typeof months !== "object") continue;
        for (const m of Object.keys(months)) {
          if (!/^\d{1,2}$/.test(m)) continue;
          const score = Number(y) * 100 + Number(m);
          if (best === null || score > best.score) {
            best = { score, date: `${y}-${String(m).padStart(2, "0")}-01` };
          }
        }
      }
    }
    if (best && best.date !== target) {
      const res2 = await get(
        `/budgets/search/getBudgetByDate?date=${encodeURIComponent(best.date)}`
      );
      if (res2.ok && hasGroups(res2.body)) {
        res = res2;
        target = best.date;
      }
    }
  }

  out.status = res.status;
  out.body = res.body;
  out.date = target;
  out.ok = !!(res.ok && hasGroups(res.body));
  if (!out.ok) {
    out.error = res.error || (res.status ? `HTTP ${res.status}` : "No budget categories returned");
  }
  return out;
}

// Runs in the EveryDollar tab's MAIN world. M2 test-write primitive: reads the
// fresh transaction via GET /transactions/{id}, then PUTs it back with the new
// merchant + note (allocations unchanged). Self-contained — serialized/injected.
// Returns status/previews only (never returns the CSRF token value).
async function pageUpdateTransaction(payload) {
  payload = payload || {};
  const txnId = String(payload.txnId || "");
  const out = {
    txnId,
    requested: {
      merchant: payload.merchant != null ? payload.merchant : null,
      note: payload.note != null ? payload.note : null,
    },
    csrfPresent: false,
    before: null,
    get: null,
    attempts: [],
    success: false,
    putStatus: null,
    responsePreview: "",
    errors: [],
  };
  if (!txnId) {
    out.errors.push("missing txnId");
    return out;
  }

  let csrf = null;
  if (typeof window._CSRF === "string" && window._CSRF.length > 0) csrf = window._CSRF;
  if (!csrf) {
    const meta = document.querySelector('meta[name="csrf-token"], meta[name="csrfToken"]');
    if (meta && meta.content) csrf = meta.content;
  }
  out.csrfPresent = !!csrf;
  const baseHeaders = { Accept: "application/json, text/plain, */*" };
  if (csrf) baseHeaders["x-csrf-token"] = csrf;

  async function req(method, path, body) {
    const headers = { ...baseHeaders };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    try {
      const r = await fetch("/app/api" + path, {
        method,
        headers,
        credentials: "include",
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await r.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text.slice(0, 4000);
      }
      return {
        status: r.status,
        ok: r.ok,
        contentType: r.headers.get("content-type"),
        body: parsed,
        bodyTextPreview: text.slice(0, 2000),
      };
    } catch (e) {
      return { status: 0, ok: false, error: String(e), bodyTextPreview: "" };
    }
  }

  function pickTxn(b) {
    if (!b) return null;
    if (Array.isArray(b)) return b.find((x) => x && x.id === txnId) || null;
    if (typeof b === "object") {
      if (b.transaction && !Array.isArray(b.transaction) && typeof b.transaction === "object") {
        if (!b.transaction.id || b.transaction.id === txnId) return b.transaction;
      }
      if (b.id === txnId || (b.merchant !== undefined && b.id !== undefined)) return b;
      if (b.data && typeof b.data === "object") {
        const d = b.data;
        if (d.transaction && !Array.isArray(d.transaction) && typeof d.transaction === "object") {
          return d.transaction;
        }
        if (d.id === txnId) return d;
      }
    }
    return null;
  }

  const path = "/transactions/" + encodeURIComponent(txnId);
  const g = await req("GET", path);
  out.get = {
    status: g.status,
    ok: g.ok,
    error: g.error || null,
    contentType: g.contentType || null,
  };
  if (!g.ok) {
    out.get.bodyPreview = (g.bodyTextPreview || "").slice(0, 500);
    if (g.error) out.errors.push("GET: " + g.error);
  }

  // Prefer the fresh GET object; fall back to the transaction object from the
  // fresh search probe (same API shape) if GET /transactions/{id} fails.
  let base = g.ok ? pickTxn(g.body) : null;
  if (!base && payload.rawTransaction && typeof payload.rawTransaction === "object") {
    base = { ...payload.rawTransaction };
    out.usedRawFromProbe = true;
  }
  if (!base || typeof base !== "object") {
    out.errors.push("no transaction object available for PUT");
    return out;
  }
  out.before = {
    id: base.id || txnId,
    date: base.date != null ? base.date : null,
    amount: base.amount != null ? base.amount : null,
    merchant: base.merchant != null ? base.merchant : null,
    note: base.note != null ? base.note : null,
    allocations: Array.isArray(base.allocations) ? base.allocations : null,
  };

  const desiredNote = payload.note !== undefined ? payload.note : base.note;
  const desiredMerchant = payload.merchant != null ? payload.merchant : base.merchant;

  // Allocation handling: either restore explicit allocations (revert), assign a
  // single budget line item (M2 category assignment), or leave unchanged.
  let allocationsChanged = false;
  let desiredAllocations = Array.isArray(base.allocations) ? base.allocations : [];
  if (Array.isArray(payload.setAllocations)) {
    desiredAllocations = payload.setAllocations;
    allocationsChanged = true;
    out.allocationMode = "set-revert";
  } else if (payload.allocation && payload.allocation.budgetItemId) {
    const a = payload.allocation;
    desiredAllocations = [
      {
        amount: base.amount,
        budgetId: a.budgetId || base.budgetId || null,
        budgetItemId: a.budgetItemId,
        date: base.date,
        label: a.label || null,
        merchant: desiredMerchant,
        transactionId: "urn:everydollar:budget:transaction:" + txnId,
        whole: true,
      },
    ];
    allocationsChanged = true;
    out.allocationMode = "assign-one";
  }

  const fullBody = { ...base, merchant: desiredMerchant, note: desiredNote };
  if (!fullBody.id) fullBody.id = txnId;
  if (allocationsChanged) fullBody.allocations = desiredAllocations;
  else if (!Array.isArray(fullBody.allocations) && out.before.allocations) {
    fullBody.allocations = out.before.allocations;
  }

  async function attempt(method, body, label) {
    const r = await req(method, path, body);
    out.attempts.push({
      label,
      method,
      status: r.status,
      ok: r.ok,
      error: r.error || null,
      responsePreview: (r.bodyTextPreview || "").slice(0, 1200),
    });
    return r;
  }

  let put = await attempt(
    "PUT",
    fullBody,
    allocationsChanged
      ? "PUT full transaction with updated merchant+note+allocations"
      : "PUT full transaction with updated merchant+note"
  );
  // Some APIs reject read-only/extra fields on PUT; retry with only the changed fields.
  if (!put.ok && [400, 409, 415, 422].includes(put.status)) {
    await new Promise((res) => setTimeout(res, 2100));
    const minimal = { merchant: desiredMerchant, note: desiredNote };
    if (allocationsChanged) minimal.allocations = desiredAllocations;
    put = await attempt(
      "PUT",
      minimal,
      allocationsChanged
        ? "PUT minimal {merchant,note,allocations}"
        : "PUT minimal {merchant,note}"
    );
  }
  out.putStatus = put.status;
  out.success = !!put.ok;
  out.responsePreview = (put.bodyTextPreview || "").slice(0, 2000);
  if (!put.ok) {
    out.errors.push(
      "PUT " +
        (put.status || "error") +
        (put.error ? " " + put.error : "") +
        (out.responsePreview ? " — " + out.responsePreview.slice(0, 300) : "")
    );
  }
  return out;
}

// Injected into the EveryDollar tab while M2 writes run, so the user can watch
// progress on the page itself (the extension popup closes when a tab is
// activated). Self-contained; re-injection updates the same overlay node.
async function pageShowOverlay(state) {
  state = state || {};
  const ID = "__amz_ed_overlay";
  let root = document.getElementById(ID);
  if (!root) {
    root = document.createElement("div");
    root.id = ID;
    root.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;width:360px;max-height:70vh;overflow:auto;" +
      "background:#ffffff;color:#1c1c1e;border:1px solid #d0d7de;border-radius:10px;" +
      "box-shadow:0 8px 28px rgba(0,0,0,.22);font:13px/1.4 system-ui,sans-serif;padding:12px 14px;";
    document.documentElement.appendChild(root);
  }
  root.textContent = "";
  const mk = (tag, text, style) => {
    const e = document.createElement(tag);
    if (text != null) e.textContent = text;
    if (style) e.style.cssText = style;
    return e;
  };
  const head = mk("div", null, "display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;");
  head.appendChild(mk("b", state.heading || "Amazon to EveryDollar", "font-size:13px"));
  const btns = mk("div");
  if (state.done) {
    const reload = mk("button", "Reload page", "font-size:11px;margin-left:6px;cursor:pointer;");
    reload.onclick = () => location.reload();
    btns.appendChild(reload);
  }
  const hide = mk("button", "Hide", "font-size:11px;margin-left:6px;cursor:pointer;");
  hide.onclick = () => root.remove();
  btns.appendChild(hide);
  head.appendChild(btns);
  root.appendChild(head);

  if (state.message) root.appendChild(mk("div", state.message, "margin-bottom:6px;color:#333;"));
  if (state.progressText || typeof state.doneCount === "number") {
    const total = Number(state.total) || 0;
    const doneN = Number(state.doneCount) || 0;
    const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((doneN / total) * 100))) : 0;
    const barOuter = mk("div", null, "height:8px;background:#e5e7eb;border-radius:4px;overflow:hidden;margin:4px 0 8px;");
    const bar = mk("div", null, "height:8px;background:#1a56db;width:" + pct + "%;transition:width .3s;");
    barOuter.appendChild(bar);
    root.appendChild(barOuter);
    if (state.progressText) root.appendChild(mk("div", state.progressText, "margin-bottom:6px;color:#555;font-size:12px;"));
  }
  const items = Array.isArray(state.items) ? state.items : [];
  for (const it of items) {
    const row = mk("div", null, "padding:3px 0;border-top:1px solid #f0f0f0;display:flex;gap:6px;align-items:baseline;");
    const icon = it.state === "done" ? "✓" : it.state === "failed" ? "✗" : "•";
    const color = it.state === "done" ? "#15803d" : it.state === "failed" ? "#b91c1c" : "#6b7280";
    row.appendChild(mk("span", icon, "color:" + color + ";font-weight:700;width:14px;flex:none;"));
    const wrap = mk("div", null, "min-width:0;");
    wrap.appendChild(mk("div", it.label || "", "font-size:12px;word-break:break-word;"));
    if (it.detail) wrap.appendChild(mk("div", it.detail, "font-size:11px;color:#6b7280;word-break:break-word;"));
    row.appendChild(wrap);
    root.appendChild(row);
  }
  return true;
}

// Runs in the Amazon tab's MAIN world. Self-contained — do not reference anything
// outside this function body (it is serialized and injected).
// Async: on infinite-scroll pages (Your Payments > Transactions, Your Orders) it
// scrolls the endless grid until no more rows load, the earliest loaded row is
// older than opts.minDate, or opts.maxScrolls is reached.
async function pageScanAmazon(opts) {
  opts = opts || {};
  const out = {
    href: location.href,
    title: document.title,
    capturedAt: new Date().toISOString(),
    pageType: "unknown",
    minDate: opts.minDate || null,
    scroll: { passes: 0, stopReason: "not-needed" },
    orderIds: [],
    orders: [],
    paymentsRows: [],
    detail: null,
    errors: [],
  };

  const MAX_ORDERS = 500;
  const MAX_LINKS = 500;
  const MAX_PAYMENT_ROWS = 2000;
  const MAX_TITLES = 50;
  const MAX_PRICES = 50;

  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const uniq = (arr) => Array.from(new Set(arr));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Order pages contain lots of links that are not item titles (discount
  // badges, price lines, "N offers from…", points, buttons, recommendation
  // carousels). Keep only text that looks like a real product title.
  function looksLikeProductTitle(s) {
    const t = clean(s);
    if (!t || t.length < 4) return false;
    if (/^[-+]?\d+(?:\.\d+)?%$/.test(t)) return false;
    if (/^\$/.test(t)) return false;
    if (/^(?:typical|list|was|now|save|you save|price)\b.*\$/i.test(t)) return false;
    if (/\boffers?\s+from\b/i.test(t)) return false;
    if (/^\d+\s*(?:pts|points)$/i.test(t)) return false;
    if (/\btypical\s*:/i.test(t)) return false;
    if (
      /^(?:add to cart|buy again|buy it again|view order(?: details)?|track package|return or replace items|write a product review|leave seller feedback|get product support|archive order|share your thoughts|see personalized recommendations|shop now|learn more|delete|remove)$/i.test(
        t
      )
    )
      return false;
    if (!/[a-z]{3}/i.test(t)) return false;
    return true;
  }

  // Recommendation carousels, nav flyouts, etc. live on the same page and
  // contain product links that are not items in this order.
  function isNoiseTitleRegion(el) {
    try {
      return !!(el && el.closest && el.closest(
        ".a-carousel, .a-carousel-card, .p13n-sc-uncoverable-faceout, .p13n-sc-carousel, " +
        "[id*='recommend'], [class*='recommend'], [id*='similar'], [class*='similar'], " +
        "[id*='sponsored'], [class*='sponsored'], [data-cel-widget*='rec'], " +
        "#rhf, #nav-flyout-wl-items, .nav-assistant-menu, .cr-get-it-now"
      ));
    } catch {
      return false;
    }
  }

  const MONEY_RE = /[-+]?\$\s?\d[\d,]*(?:\.\d{2})?/g;
  const DATE_RE = /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}\b/;
  const ORDER_ID_RE = /\b([A-Z0-9]{3}-\d{7}-\d{7})\b/i;

  const minDateMs = opts.minDate ? Date.parse(opts.minDate) : null;
  const maxScrolls = Math.min(opts.maxScrolls || 40, 100);
  const settleMs = opts.settleMs || 1200;

  function parseDateMs(s) {
    if (!s) return null;
    const t = Date.parse(s);
    return isNaN(t) ? null : t;
  }

  function parseRowCents(row) {
    const money = Array.isArray(row.money) ? row.money : row.money ? [row.money] : [];
    const vals = [];
    for (const raw of money) {
      const str = String(raw || "").trim();
      const neg = /-\s*\d/.test(str) || /^\s*-\s*\$/.test(str);
      const mm = str.match(/(\d[\d,]*(?:\.\d{1,2})?)/);
      if (!mm) continue;
      const abs = Math.round(parseFloat(mm[1].replace(/,/g, "")) * 100);
      if (!isFinite(abs)) continue;
      vals.push(neg ? -abs : abs);
    }
    return vals.length ? (vals.find((v) => v < 0) !== undefined ? vals.find((v) => v < 0) : vals[0]) : null;
  }

  function extractMoney(str) {
    const m = String(str || "").match(MONEY_RE);
    return m ? uniq(m.map((x) => x.replace(/\s+/g, ""))) : [];
  }

  // The link on a Transactions row / order card points at the real order page
  // (and may carry extra params a constructed URL would miss), so keep it.
  function orderHrefFromLink(link) {
    try {
      const u = new URL(link.href, location.href);
      if (!/(^|\.)amazon\.com$/i.test(u.hostname)) return null;
      if (!/orderID=|order-details/i.test(u.pathname + u.search)) return null;
      return u.href;
    } catch {
      return null;
    }
  }

  function orderIdFromHref(href) {
    try {
      const u = new URL(href, location.href);
      const q = u.searchParams.get("orderID") || u.searchParams.get("orderId");
      if (q) return q;
      const m = u.pathname.match(/\/gp\/your-account\/order-details\/([A-Z0-9-]+)/i);
      if (m) return m[1];
      const m2 = u.pathname.match(/order-details[\/-]([0-9-]{10,})/i);
      if (m2) return m2[1];
    } catch {}
    return null;
  }

  function isVisible(el) {
    try {
      return el.getClientRects().length > 0;
    } catch {
      return true;
    }
  }

  // Root elements for payment transaction rows: prefer <tr>, otherwise the
  // element itself. Nested matches (our selector hits tr + inner divs) collapse
  // to one root, and hidden responsive duplicates are skipped.
  let rowWrapperDrops = 0;
  function paymentRowRoots() {
    const roots = [];
    const seen = new Set();
    const els = document.querySelectorAll('tr, [class*="transaction-row"], [data-testid*="transaction"]');
    for (const el of els) {
      let root = el.tagName === "TR" ? el : el.closest("tr") || el;
      if (seen.has(root)) continue;
      if (!isVisible(root)) continue;
      seen.add(root);
      roots.push(root);
    }
    // The selector can hit both a wrapper (e.g. div[class*="transaction-row"]) and its
    // inner <tr>. Keep only the innermost candidate: drop any root that contains another.
    const out = [];
    for (const r of roots) {
      let isWrapper = false;
      for (const o of roots) {
        if (o === r) continue;
        try {
          if (r.contains(o)) {
            isWrapper = true;
            break;
          }
        } catch {}
      }
      if (isWrapper) {
        rowWrapperDrops++;
        continue;
      }
      out.push(r);
    }
    return out;
  }

  function parsePaymentsRow(root) {
    const text = clean(root.innerText || root.textContent || "");
    if (!text) return null;
    const money = extractMoney(text);
    const dm = text.match(DATE_RE);
    let orderId = null;
    let orderHref = null;
    const link = root.querySelector('a[href*="orderID="], a[href*="order-details"]');
    if (link) {
      orderId = orderIdFromHref(link.href);
      orderHref = orderHrefFromLink(link);
    }
    if (!orderId) {
      const tm = text.match(/Order\s*#?\s*([A-Z0-9]{3}-\d{7}-\d{7})/i) || text.match(ORDER_ID_RE);
      if (tm) orderId = tm[1];
    }
    if (!money.length && !dm && !orderId) return null;
    const status = /\bRefunded\b/i.test(text) ? "refunded" : /\bCharged\b/i.test(text) ? "charged" : null;
    return {
      date: dm ? clean(dm[0]) : null,
      money,
      orderId,
      orderHref,
      status,
      text: text.slice(0, 400),
    };
  }

  function parseOrderCard(card) {
    const text = clean(card.innerText || card.textContent || "");
    if (!text) return null;

    let orderId = null;
    let orderHref = null;
    const link = card.querySelector('a[href*="orderID="], a[href*="order-details"]');
    if (link) {
      orderId = orderIdFromHref(link.href);
      orderHref = orderHrefFromLink(link);
    }
    if (!orderId) {
      const m = text.match(ORDER_ID_RE);
      if (m) orderId = m[1];
    }

    let total = null;
    const tm = text.match(/(?:Order total|Grand Total|Total)[^$]{0,40}([-+]?\$\s?\d[\d,]*(?:\.\d{2})?)/i);
    if (tm) total = tm[1].replace(/\s+/g, "");

    let placedDate = null;
    const dm = text.match(/(?:Order placed|Placed)\s*([A-Z][a-z]{2,8}\.?\s+\d{1,2},?\s+\d{4})/i);
    if (dm) placedDate = clean(dm[1]);
    if (!placedDate) {
      const d2 = text.match(DATE_RE);
      if (d2) placedDate = clean(d2[0]);
    }

    const titles = [];
    const titleEls = Array.from(card.querySelectorAll("a.a-link-normal, a[href*='/dp/'], a[href*='/gp/product/']"));
    for (const t of titleEls) {
      if (titles.length >= MAX_TITLES) break;
      if (isNoiseTitleRegion(t)) continue;
      const label = clean(t.innerText || t.getAttribute("title") || "");
      if (looksLikeProductTitle(label) && !titles.includes(label)) titles.push(label.slice(0, 300));
    }

    return {
      orderId,
      orderHref,
      total,
      placedDate,
      titles,
      prices: extractMoney(text).slice(0, MAX_PRICES),
      textPreview: text.slice(0, 1500),
    };
  }

  function earliestFrom(items, dateField) {
    let min = null;
    for (const it of items) {
      const t = parseDateMs(it[dateField]);
      if (t !== null && (min === null || t < min)) min = t;
    }
    return min;
  }

  // Elements that can scroll independently of the window (Amazon sometimes puts the
  // transactions grid inside an overflow container, so window.scrollTo alone does nothing).
  function scrollableAncestors() {
    const out = [];
    try {
      const els = Array.from(document.querySelectorAll("div, section, main, ul, table"));
      for (const el of els) {
        if (el === document.body || el === document.documentElement) continue;
        if (el.scrollHeight <= el.clientHeight + 20) continue;
        const cs = getComputedStyle(el);
        if (/(auto|scroll)/.test(cs.overflowY) && el.clientHeight > 80) out.push(el);
      }
    } catch {}
    return out.slice(0, 5);
  }

  function fireScroll(el) {
    try {
      el.dispatchEvent(new Event("scroll", { bubbles: true }));
    } catch {}
  }

  function fireWheel(target, deltaY) {
    try {
      const ev = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true, view: window });
      target.dispatchEvent(ev);
    } catch {}
  }

  // One scroll "nudge": advance the page (and any inner scroll containers) in several
  // incremental steps, like a user scrolling down, so the endless grid's lazy-loader
  // (scroll listeners / IntersectionObserver on a sentinel) fires and appends rows.
  async function nudgeScroll() {
    const sc = document.scrollingElement || document.documentElement;
    const vh = window.innerHeight || 800;
    const containers = scrollableAncestors();
    for (let step = 0; step < 3; step++) {
      try {
        const max = Math.max(sc.scrollHeight, document.body ? document.body.scrollHeight : 0);
        const cur = window.pageYOffset || sc.scrollTop || 0;
        const next = Math.min(max, cur + Math.max(350, Math.round(vh * 0.85)));
        window.scrollTo(0, next);
        sc.scrollTop = next;
        fireScroll(window);
        fireScroll(document);
        const midTarget = document.elementFromPoint(Math.floor(window.innerWidth / 2), Math.floor(vh / 2)) || document.body;
        fireWheel(midTarget, 450);
      } catch {}
      for (const el of containers) {
        try {
          el.scrollTop = el.scrollHeight;
          fireScroll(el);
          fireWheel(el, 450);
        } catch {}
      }
      await sleep(220);
    }
    // Finish at the very bottom and nudge the last row into view.
    try {
      const roots = paymentRowRoots();
      if (roots.length) roots[roots.length - 1].scrollIntoView({ block: "end" });
      window.scrollTo(0, sc.scrollHeight);
      sc.scrollTop = sc.scrollHeight;
      fireScroll(window);
      for (const el of containers) {
        el.scrollTop = el.scrollHeight;
        fireScroll(el);
      }
    } catch {}
  }

  // Generic infinite-scroll driver for endless grids (no "Show more" button; rows
  // load automatically as the page is scrolled).
  //   getItems() -> array of currently captured items (length used for progress)
  //   onPass()   -> scan DOM into captured map/array; returns current items
  async function autoScroll(getItems, onPass, stopCheck) {
    let passes = 0;
    let noProgress = 0;
    let stopReason = "max-scrolls";
    const checkStop = () => {
      if (!stopCheck) return null;
      try {
        return stopCheck(getItems()) || null;
      } catch {
        return null;
      }
    };
    // Let a freshly loaded grid finish its initial render before the first scroll.
    await sleep(Math.min(900, settleMs));
    if (onPass) onPass();
    {
      const early = checkStop();
      if (early) return { passes, stopReason: early };
    }
    while (passes < maxScrolls) {
      const itemsNow = getItems();
      if (minDateMs !== null) {
        const earliest = earliestFrom(itemsNow, itemsNow.length && itemsNow[0].placedDate !== undefined ? "placedDate" : "date");
        if (earliest !== null && earliest <= minDateMs) {
          stopReason = "reached-min-date";
          break;
        }
      }
      const beforeCount = itemsNow.length;
      const beforeH = document.documentElement.scrollHeight;

      await nudgeScroll();
      await sleep(settleMs);
      if (onPass) onPass();
      const afterItems = getItems();
      const afterCount = afterItems.length;
      const afterH = document.documentElement.scrollHeight;
      passes++;
      {
        const early = checkStop();
        if (early) {
          stopReason = early;
          break;
        }
      }
      if (afterCount > beforeCount || afterH > beforeH) noProgress = 0;
      else noProgress++;
      if (noProgress >= 4) {
        stopReason = "no-more-rows";
        break;
      }
    }
    return { passes, stopReason };
  }

  try {
    const href = location.href;
    if (/\/order-details|\/gp\/your-account\/order-details|orderID=/i.test(href)) {
      out.pageType = "order-details";
    } else if (/your-orders|order-history|order-filters/i.test(href)) {
      out.pageType = "orders";
    } else if (/yourpayments\/transactions|cpe\/yourpayments|your-account\/transactions/i.test(href)) {
      out.pageType = "payments-transactions";
    }

    // Collect order links from anywhere on the page.
    try {
      const anchors = Array.from(document.querySelectorAll('a[href*="orderID="], a[href*="order-details"]'));
      const ids = [];
      for (const a of anchors) {
        if (ids.length >= MAX_LINKS) break;
        const id = orderIdFromHref(a.href);
        if (id) ids.push(id);
      }
      out.orderIds = uniq(ids).slice(0, MAX_LINKS);
    } catch (e) {
      out.errors.push("orderLinks: " + String(e));
    }

    if (out.pageType === "orders" || out.pageType === "unknown") {
      try {
        const CARD_SEL =
          '.order-card, [class*="order-card"], [data-testid="order-card"], #ordersContainer .a-box, .js-order-card';
        const cardMap = new Map(); // element -> parsed (preserves DOM/load order)
        const sigCap = {}; // re-render guard: max copies of a signature seen in one pass
        const orderSig = (p) =>
          [p.orderId || "", p.placedDate || "", p.total || "", (p.titles || []).join(";")].join("|");
        const scanCards = () => {
          const cards = Array.from(document.querySelectorAll(CARD_SEL));
          const counts = {};
          for (const card of cards) {
            if (!isVisible(card)) continue;
            let p = cardMap.get(card);
            if (!p) {
              if (cardMap.size >= MAX_ORDERS) break;
              try {
                p = parseOrderCard(card);
              } catch (e) {
                out.errors.push("orderCard: " + String(e));
              }
              if (p) cardMap.set(card, p);
            }
            if (p) {
              const sig = orderSig(p);
              counts[sig] = (counts[sig] || 0) + 1;
            }
          }
          for (const sig in counts) if (!sigCap[sig] || counts[sig] > sigCap[sig]) sigCap[sig] = counts[sig];
          return Array.from(cardMap.values());
        };
        scanCards();
        if (out.pageType === "orders") {
          out.scroll = await autoScroll(() => Array.from(cardMap.values()), scanCards);
        }
        // Cap each signature at the most copies that ever appeared together in a pass
        // (keeps genuine duplicate rows, drops copies created by DOM re-render on scroll).
        {
          const emitted = {};
          const orders = [];
          for (const p of cardMap.values()) {
            const sig = orderSig(p);
            if ((emitted[sig] || 0) >= (sigCap[sig] || 1)) continue;
            emitted[sig] = (emitted[sig] || 0) + 1;
            orders.push(p);
          }
          out.orders = orders.slice(0, MAX_ORDERS);
        }
        const ids = out.orderIds.slice();
        for (const o of out.orders) if (o.orderId) ids.push(o.orderId);
        out.orderIds = uniq(ids).slice(0, MAX_LINKS);
      } catch (e) {
        out.errors.push("orders: " + String(e));
      }
    }

    if (out.pageType === "order-details") {
      try {
        const bodyText = clean(document.body ? document.body.innerText : "").slice(0, 60000);
        const prices = [];
        for (const el of Array.from(document.querySelectorAll(".a-price .a-offscreen")).slice(0, MAX_PRICES)) {
          const v = clean(el.textContent || "");
          if (v) prices.push(v.replace(/\s+/g, ""));
        }
        let placedDate = null;
        const dm = bodyText.match(/(?:Order placed|Placed)\s*([A-Z][a-z]{2,8}\.?\s+\d{1,2},?\s+\d{4})/i);
        if (dm) placedDate = clean(dm[1]);
        if (!placedDate) {
          const d2 = bodyText.match(DATE_RE);
          if (d2) placedDate = clean(d2[0]);
        }
        const titles = [];
        const items = [];
        const parsePriceNum = (raw) => {
          const m = String(raw || "").match(/\$\s?(\d[\d,]*(?:\.\d{1,2})?)/);
          if (!m) return null;
          const n = Math.round(parseFloat(m[1].replace(/,/g, "")) * 100);
          if (!isFinite(n) || n < 0) return null;
          return { price: "$" + (n / 100).toFixed(2), priceCents: n };
        };
        const extractItemPrice = (scope) => {
          if (!scope) return null;
          // Prefer the current price; ignore struck-through list prices.
          const selectors = [
            ".a-price:not(.a-text-price):not(.a-text-strike) .a-offscreen",
            ".a-price .a-offscreen",
            ".a-color-price",
          ];
          for (const sel of selectors) {
            let els = [];
            try {
              els = Array.from(scope.querySelectorAll(sel)).slice(0, 8);
            } catch {}
            for (const el of els) {
              const info = parsePriceNum(el.textContent || "");
              if (info) return info;
            }
          }
          try {
            const text = clean(scope.innerText || scope.textContent || "");
            const info = parsePriceNum(text);
            if (info) return info;
          } catch {}
          return null;
        };
        // Amazon's order-details page uses #orderDetails and wraps each item in
        // .js-order-card grid rows. The real item title link lives in the right
        // column (.a-fixed-left-grid-col.a-col-right); the left column is just
        // the thumbnail. Scoping here also keeps "Buy it again"/other links in
        // the order card from being mistaken for extra order items.
        const detailRoot =
          document.querySelector("#orderDetails") ||
          document.querySelector("#detailOrders") ||
          document.querySelector("[id*='orderDetails']") ||
          document.querySelector("#yourOrders") ||
          document.body ||
          document;
        const pushTitle = (label, priceInfo) => {
          const t = clean(label);
          if (!t || titles.length >= MAX_TITLES) return false;
          if (!looksLikeProductTitle(t) || titles.includes(t)) return false;
          const finalTitle = t.slice(0, 300);
          titles.push(finalTitle);
          items.push({
            title: finalTitle,
            price: (priceInfo && priceInfo.price) || null,
            priceCents: priceInfo && Number.isFinite(priceInfo.priceCents) ? priceInfo.priceCents : null,
          });
          return true;
        };
        const TITLE_ANCHOR_SEL =
          "a.a-link-normal, a[href*='/dp/'], a[href*='/gp/product/']";
        const PRODUCT_LINK_SEL = "a[href*='/gp/product/'], a[href*='/dp/']";
        const asinFromAnchor = (el) => {
          try {
            const href = el.getAttribute("href") || "";
            const m = href.match(/\/(?:gp\/product|dp)\/([A-Z0-9]{10})(?:[/?]|$)/i);
            return m ? m[1].toUpperCase() : null;
          } catch {
            return null;
          }
        };
        // A single Amazon item can expose several product links in the same
        // card ("Buy it again", thumbnails, option links). Group by ASIN so an
        // order's items are counted once per actual product, not once per link.
        const seenAsins = new Set();
        const pushItemTitle = (label, asin, priceInfo) => {
          if (asin) {
            if (seenAsins.has(asin)) return false;
            seenAsins.add(asin);
          }
          return pushTitle(label, priceInfo);
        };
        // Preferred: one title per item right-column inside the order cards.
        let rightCols = Array.from(
          detailRoot.querySelectorAll(".js-order-card .a-fixed-left-grid-col.a-col-right")
        );
        if (!rightCols.length) {
          rightCols = Array.from(detailRoot.querySelectorAll(".a-fixed-left-grid-col.a-col-right"));
        }
        let usedRightCols = false;
        for (const col of rightCols) {
          if (isNoiseTitleRegion(col)) continue;
          // Real item rows have a thumbnail/product link in the left column.
          const grid = col.closest(".a-fixed-left-grid");
          const leftCol = grid && grid.querySelector(".a-fixed-left-grid-col.a-col-left");
          // Inside an explicit order card, require the paired left (thumbnail)
          // column. On simpler order-details layouts there may be no
          // .js-order-card wrapper at all, so allow the right column there.
          if (col.closest(".js-order-card") && !leftCol) continue;
          // Only real product-link anchors are item titles. Action/help/shipping
          // links in the same column can also be long text, so never accept them.
          const anchors = Array.from(col.querySelectorAll(PRODUCT_LINK_SEL));
          let picked = null;
          for (const el of anchors) {
            if (isNoiseTitleRegion(el)) continue;
            const label = clean(el.innerText || el.textContent || el.getAttribute("title") || "");
            if (!looksLikeProductTitle(label)) continue;
            const asin = asinFromAnchor(el);
            if (asin && seenAsins.has(asin)) {
              picked = null;
              break; // duplicate link for an item already captured
            }
            const priceInfo = extractItemPrice(col) || extractItemPrice(grid);
            picked = { label, asin, priceInfo };
            break;
          }
          if (picked && pushItemTitle(picked.label, picked.asin, picked.priceInfo)) {
            usedRightCols = true;
          }
        }
        if (!usedRightCols) {
          // Fallback: product links in the order cards, then filtered page links.
          // Group by ASIN and keep the longest label (the title link, not an
          // action/thumbnail link for the same product).
          const cardRoots = Array.from(detailRoot.querySelectorAll(".js-order-card"));
          let titleEls = [];
          if (cardRoots.length) {
            for (const card of cardRoots) titleEls.push(...Array.from(card.querySelectorAll(PRODUCT_LINK_SEL)));
          } else {
            titleEls = Array.from(detailRoot.querySelectorAll(PRODUCT_LINK_SEL));
          }
          if (!titleEls.length) {
            titleEls = Array.from(detailRoot.querySelectorAll(".js-order-card a.a-link-normal"));
          }
          if (!titleEls.length) {
            titleEls = Array.from(detailRoot.querySelectorAll(TITLE_ANCHOR_SEL));
          }
          const byAsin = new Map();
          for (const el of titleEls) {
            if (isNoiseTitleRegion(el)) continue;
            const label = clean(el.innerText || el.textContent || el.getAttribute("title") || "");
            if (!looksLikeProductTitle(label)) continue;
            const asin = asinFromAnchor(el);
            const key = asin ? "asin:" + asin : "title:" + label.toLowerCase();
            const priceInfo =
              extractItemPrice(el.closest(".a-fixed-left-grid") || el.closest(".js-order-card") || el) ||
              extractItemPrice(el.parentElement);
            const prev = byAsin.get(key);
            if (!prev) {
              byAsin.set(key, { label, asin, priceInfo });
            } else {
              if (label.length > prev.label.length) prev.label = label;
              if (!prev.priceInfo && priceInfo) prev.priceInfo = priceInfo;
            }
          }
          for (const v of byAsin.values()) {
            if (titles.length >= MAX_TITLES) break;
            pushItemTitle(v.label, v.asin, v.priceInfo);
          }
        }
        let orderId = orderIdFromHref(location.href);
        if (!orderId) {
          const om = bodyText.match(/Order\s*#?\s*([A-Z0-9]{3}-\d{7}-\d{7})/i) || bodyText.match(ORDER_ID_RE);
          if (om) orderId = om[1];
        }
        out.detail = {
          orderId,
          placedDate,
          prices: uniq(prices),
          titles,
          items,
          money: extractMoney(bodyText).slice(0, MAX_PRICES),
          textPreview: bodyText.slice(0, 4000),
        };
      } catch (e) {
        out.errors.push("detail: " + String(e));
      }
    }

    if (out.pageType === "payments-transactions") {
      try {
        const rowMap = new Map(); // element -> parsed row
        const sigCap = {}; // re-render guard: max copies of a signature seen in one pass
        const rowSig = (p) =>
          [p.date || "", (p.money || []).join(","), p.orderId || "", p.status || "", p.text || ""].join("|");
        const scanRows = () => {
          const counts = {};
          for (const root of paymentRowRoots()) {
            let p = rowMap.get(root);
            if (!p) {
              if (rowMap.size >= MAX_PAYMENT_ROWS) break;
              try {
                p = parsePaymentsRow(root);
              } catch (e) {
                out.errors.push("paymentsRow: " + String(e));
              }
              if (p) rowMap.set(root, p);
            }
            if (p) {
              const sig = rowSig(p);
              counts[sig] = (counts[sig] || 0) + 1;
            }
          }
          for (const sig in counts) if (!sigCap[sig] || counts[sig] > sigCap[sig]) sigCap[sig] = counts[sig];
          return Array.from(rowMap.values());
        };
        scanRows();
        // Target-aware early stop: when ED gave us specific new "Amazon" transactions
        // to hunt for, stop scrolling once every target has a candidate charge AND
        // rows are loaded back past (earliest target - 10d preferred window).
        // Otherwise autoScroll stops at the target-derived minDate (target - 30d).
        const targets = Array.isArray(opts.targets)
          ? opts.targets.filter((t) => t && typeof t.amountCents === "number" && t.date)
          : [];
        const DAY_MS = 24 * 3600 * 1000;
        let earliestTargetMs = null;
        for (const t of targets) {
          const ms = parseDateMs(t.date);
          if (ms !== null && (earliestTargetMs === null || ms < earliestTargetMs)) earliestTargetMs = ms;
        }
        const allTargetsFound = (rows) => {
          if (!targets.length || earliestTargetMs === null) return false;
          const earliestRow = earliestFrom(rows, "date");
          if (earliestRow === null || earliestRow > earliestTargetMs - 10 * DAY_MS) return false;
          for (const t of targets) {
            const tMs = parseDateMs(t.date);
            if (tMs === null) return false;
            let found = false;
            for (const r of rows) {
              if (parseRowCents(r) !== t.amountCents) continue;
              const rMs = parseDateMs(r.date);
              if (rMs !== null && Math.abs(rMs - tMs) <= 30 * DAY_MS) {
                found = true;
                break;
              }
            }
            if (!found) return false;
          }
          return true;
        };
        out.scroll = await autoScroll(
          () => Array.from(rowMap.values()),
          scanRows,
          (rows) => (allTargetsFound(rows) ? "found-all-targets" : null)
        );
        out.diag = { wrapperDrops: rowWrapperDrops };
        {
          const emitted = {};
          const rows = [];
          for (const p of rowMap.values()) {
            const sig = rowSig(p);
            if ((emitted[sig] || 0) >= (sigCap[sig] || 1)) continue;
            emitted[sig] = (emitted[sig] || 0) + 1;
            rows.push(p);
          }
          out.paymentsRows = rows.slice(0, MAX_PAYMENT_ROWS);
        }
        const ids = out.orderIds.slice();
        for (const r of out.paymentsRows) if (r.orderId) ids.push(r.orderId);
        out.orderIds = uniq(ids).slice(0, MAX_LINKS);
      } catch (e) {
        out.errors.push("payments: " + String(e));
      }
    }
  } catch (e) {
    out.errors.push("scan: " + String(e));
  }

  return out;
}

// Runs in the Amazon tab's MAIN world. Returns raw outerHTML for offline parser tuning.
function pageDumpHtml() {
  let html = "";
  try {
    html = document.documentElement.outerHTML;
  } catch (e) {
    return { href: location.href, title: document.title, capturedAt: new Date().toISOString(), html: "", error: String(e) };
  }
  return {
    href: location.href,
    title: document.title,
    capturedAt: new Date().toISOString(),
    html: html.length > 5000000 ? html.slice(0, 5000000) : html,
    truncated: html.length > 5000000,
  };
}

async function injectMain(tabId, func, args) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func,
    args: args || [],
  });
  return results && results[0] && results[0].result;
}

async function runAmazonScan(msg) {
  let tab = null;
  let openedTab = false;
  try {
    const ensured = await ensureAmazonTransactionsTab();
    tab = ensured.tab;
    openedTab = ensured.opened;
  } catch (e) {
    return { ok: false, error: "Could not open the Amazon Transactions page: " + String(e) };
  }
  if (!tab) {
    return {
      ok: false,
      error: `Could not open ${AMAZON_TX_URL}. Log in to Amazon and try again.`,
    };
  }
  if (msg.activate && !tab.active) {
    // Lazy loading / scroll handlers in a background tab can be throttled;
    // bring it to the front for the duration of the scan.
    try {
      await chrome.tabs.update(tab.id, { active: true });
      await _bgSleep(700);
    } catch {}
  }
  // If the tab was just opened, make sure it finished navigating to the
  // Transactions page before injecting.
  if (openedTab) {
    try {
      tab = await waitForTabLoad(tab.id, 15000);
      await waitForPaymentRows(tab.id, 8000);
    } catch {}
  }
  const data = await injectMain(tab.id, pageScanAmazon, [
    {
      minDate: msg.minDate || null,
      maxScrolls: msg.maxScrolls || 40,
      settleMs: msg.settleMs || 1200,
      targets: Array.isArray(msg.targets) ? msg.targets : null,
    },
  ]);
  if (!data) {
    return { ok: false, error: "Injection returned no data (page may still be loading)." };
  }
  // Persist in the background too, so a scan survives the popup closing
  // (activating the Amazon tab dismisses the popup).
  try {
    if (typeof persistAmazonScan === "function") await persistAmazonScan(data);
  } catch {}
  return { ok: true, tabUrl: tab.url, tabId: tab.id, openedTab, data };
}

async function runEdProbe(msg) {
  let tab = null;
  let openedTab = false;
  try {
    const ensured = await ensureEdBudgetTab();
    tab = ensured.tab;
    openedTab = ensured.opened;
  } catch (e) {
    return { ok: false, error: "Could not open the EveryDollar budget page: " + String(e) };
  }
  if (!tab) {
    return {
      ok: false,
      error: `Could not open ${ED_BUDGET_URL}. Log in to EveryDollar and try again.`,
    };
  }
  if (openedTab) {
    try {
      tab = await waitForTabLoad(tab.id, 15000);
      await _bgSleep(1000);
    } catch {}
  }
  const data = await injectMain(tab.id, pageProbe, [
    { startDate: msg.startDate, endDate: msg.endDate },
  ]);
  if (!data) {
    return { ok: false, error: "Injection returned no data (page may still be loading)." };
  }
  return { ok: true, tabUrl: tab.url, tabId: tab.id, openedTab, data };
}

// Fresh read of the user's actual EveryDollar budget categories (read-only).
// Stores the flattened list in chrome.storage.local under `edBudget` so both
// the popup and the expanded view can use it, and returns it to the caller.
async function runBudgetProbe(msg) {
  let tab = null;
  let openedTab = false;
  try {
    const ensured = await ensureEdBudgetTab();
    tab = ensured.tab;
    openedTab = ensured.opened;
  } catch (e) {
    return { ok: false, error: "Could not open the EveryDollar budget page: " + String(e) };
  }
  if (!tab) {
    return {
      ok: false,
      error: `Could not open ${ED_BUDGET_URL}. Log in to EveryDollar and try again.`,
    };
  }
  if (openedTab) {
    try {
      tab = await waitForTabLoad(tab.id, 15000);
      await _bgSleep(1000);
    } catch {}
  }
  const data = await injectMain(tab.id, pageBudgetProbe, [
    { date: (msg && msg.date) || null },
  ]);
  if (!data) {
    return { ok: false, error: "Injection returned no data (page may still be loading)." };
  }
  const budget = EDMatcher.extractBudgetItems(data.body);
  if (!budget.items.length) {
    return {
      ok: false,
      error: data.error || "EveryDollar returned no budget categories.",
      budget,
    };
  }
  const stored = {
    ...budget,
    capturedAt: new Date().toISOString(),
    sourceDate: data.date || null,
  };
  try {
    await chrome.storage.local.set({ edBudget: stored });
  } catch {}
  return { ok: true, budget: stored, openedTab };
}

async function runAmazonEnrichOrders(msg) {
  const raw = Array.isArray(msg.orderIds) ? msg.orderIds : [];
  const orderIds = Array.from(
    new Set(raw.filter((id) => /^[A-Z0-9]{3}-\d{7}-\d{7}$/i.test(String(id))))
  ).slice(0, 20);
  if (!orderIds.length) {
    return { ok: false, error: "No valid order IDs to enrich." };
  }
  const got = await chrome.storage.local.get("amazonOrders");
  const orders = got.amazonOrders || {};
  // Remove non-title junk saved by older scans so those orders get re-fetched.
  for (const o of Object.values(orders)) {
    if (o && Array.isArray(o.titles)) {
      const seen = new Set();
      o.titles = o.titles.filter((t) => {
        if (!t || isNoiseOrderTitle(t)) return false;
        const key = String(t).replace(/\s+/g, " ").trim().toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
  }
  const results = {};
  const errors = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitForTabComplete(tabId, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const t = await chrome.tabs.get(tabId);
        if (t && t.status === "complete") return t;
      } catch (e) {
        throw new Error("tab closed while loading");
      }
      await sleep(400);
    }
    throw new Error("timeout waiting for order page to load");
  }

  // Fetch order detail pages concurrently (up to CONCURRENCY background tabs at once).
  const CONCURRENCY = Math.max(1, Math.min(16, Number(msg.concurrency) || 12));
  // Force a one-time re-fetch for orders parsed by older versions, which may
  // contain extra links (recommendations / "Buy it again") as extra items.
  const pending = orderIds.filter(
    (id) =>
      !(
        orders[id] &&
        orders[id].titlesClean === true &&
        orders[id].titlesVersion === BG_ORDER_TITLES_VERSION &&
        Array.isArray(orders[id].titles) &&
        orders[id].titles.length
      )
  );
  for (const id of orderIds) {
    if (!pending.includes(id)) results[id] = orders[id];
  }

  async function fetchOrder(orderId) {
    let tab = null;
    try {
      const storedHref = orders[orderId] && orders[orderId].href;
      const url =
        storedHref && /^https:\/\/(www\.)?amazon\.com\//i.test(storedHref)
          ? storedHref
          : `https://www.amazon.com/gp/your-account/order-details?orderID=${encodeURIComponent(orderId)}`;
      tab = await chrome.tabs.create({ url, active: false });
      await waitForTabComplete(tab.id, 30000);
      await sleep(1500); // let page JS render the order contents
      const data = await injectMain(tab.id, pageScanAmazon, [{ minDate: null, maxScrolls: 1 }]);
      if (data && data.detail) {
        orders[orderId] = {
          ...(orders[orderId] || {}),
          titles: data.detail.titles || [],
          items: Array.isArray(data.detail.items) ? data.detail.items : [],
          placedDate: data.detail.placedDate || (orders[orderId] && orders[orderId].placedDate) || null,
          titlesClean: true,
          titlesVersion: BG_ORDER_TITLES_VERSION,
        };
        results[orderId] = orders[orderId];
      } else {
        errors.push(orderId + ": no detail parsed");
      }
    } catch (e) {
      errors.push(orderId + ": " + String(e));
    } finally {
      if (tab && tab.id) {
        try {
          await chrome.tabs.remove(tab.id);
        } catch {}
      }
    }
  }

  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= pending.length) return;
      await fetchOrder(pending[i]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, pending.length) }, () => worker())
  );
  await chrome.storage.local.set({ amazonOrders: orders });
  return { ok: true, results, errors, concurrency: CONCURRENCY };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "probeEd") {
    (async () => {
      try {
        sendResponse(await runEdProbe(msg));
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (msg && msg.type === "probeBudget") {
    (async () => {
      try {
        sendResponse(await runBudgetProbe(msg));
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (msg && msg.type === "amazonProbe") {
    (async () => {
      try {
        sendResponse(await runAmazonScan(msg));
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (msg && msg.type === "amazonEnrichOrders") {
    (async () => {
      try {
        sendResponse(await runAmazonEnrichOrders(msg));
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (msg && msg.type === "runAutoStage") {
    (async () => {
      try {
        if (_autoStageRunning) {
          sendResponse({ ok: false, error: "Auto-match & stage is already running." });
          return;
        }
        // Fire-and-forget: the pipeline runs in the service worker and survives
        // the popup closing (activating the Amazon tab closes the popup).
        runAutoStagePipeline(msg).catch((e) => {
          try {
            stageLog("error", "Pipeline promise rejected: " + String(e));
          } catch {}
        });
        sendResponse({ ok: true, started: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (msg && msg.type === "autoStageStatus") {
    (async () => {
      try {
        const got = await chrome.storage.local.get([
          STAGE_STATUS_KEY,
          STAGE_LOG_KEY,
          STAGE_RESULT_KEY,
        ]);
        let status = got[STAGE_STATUS_KEY] || null;
        // If the stored status says "running" but this worker has no pipeline in
        // flight, the service worker was restarted mid-run — mark it failed so
        // the popup does not wait forever.
        if (status && status.running === true && !_autoStageRunning) {
          const error =
            "Background service worker restarted mid-run — the pipeline was interrupted. Check the pipeline log and try again.";
          status = {
            ...status,
            running: false,
            ok: false,
            error,
            finishedAt: new Date().toISOString(),
          };
          try {
            await chrome.storage.local.set({ [STAGE_STATUS_KEY]: status });
            await stageLog("error", error);
          } catch {}
        }
        sendResponse({
          ok: true,
          running: _autoStageRunning,
          status,
          log: got[STAGE_LOG_KEY] || [],
          hasResult: !!got[STAGE_RESULT_KEY],
        });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (msg && msg.type === "m2Apply") {
    (async () => {
      try {
        if (_m2WriteRunning) {
          sendResponse({ ok: false, error: "A write/revert is already running." });
          return;
        }
        runM2ApplyPipeline(msg).catch((e) => {
          try {
            stageLog("error", "Apply promise rejected: " + String(e));
          } catch {}
        });
        sendResponse({ ok: true, started: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (msg && msg.type === "m2Revert") {
    (async () => {
      try {
        if (_m2WriteRunning) {
          sendResponse({ ok: false, error: "A write/revert is already running." });
          return;
        }
        runM2RevertPipeline(msg).catch((e) => {
          try {
            stageLog("error", "Revert promise rejected: " + String(e));
          } catch {}
        });
        sendResponse({ ok: true, started: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (msg && msg.type === "m2WriteStatus") {
    (async () => {
      try {
        const got = await chrome.storage.local.get([WRITE_STATUS_KEY, STAGE_LOG_KEY, ED_WRITE_AUDIT_KEY]);
        let status = got[WRITE_STATUS_KEY] || null;
        if (status && status.running === true && !_m2WriteRunning) {
          const error =
            "Background service worker restarted mid-run — the write batch was interrupted. Check the log and the audit before retrying.";
          status = { ...status, running: false, ok: false, error, message: error, finishedAt: new Date().toISOString() };
          try {
            await chrome.storage.local.set({ [WRITE_STATUS_KEY]: status });
            await stageLog("error", error);
          } catch {}
        }
        sendResponse({
          ok: true,
          running: _m2WriteRunning,
          status,
          log: got[STAGE_LOG_KEY] || [],
          audit: Array.isArray(got[ED_WRITE_AUDIT_KEY]) ? got[ED_WRITE_AUDIT_KEY] : [],
        });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (msg && msg.type === "clearBadge") {
    try {
      setBadge("", "#1a56db", "Amazon to EveryDollar");
      sendResponse({ ok: true });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return false;
  }

  if (msg && msg.type === "amazonDumpHtml") {
    (async () => {
      try {
        const tab = await findAmazonTab();
        if (!tab) {
          sendResponse({
            ok: false,
            error:
              "No amazon.com tab found. Open Amazon (Your Orders, an order details page, or Your Payments > Transactions) first.",
          });
          return;
        }
        const data = await injectMain(tab.id, pageDumpHtml);
        if (!data) {
          sendResponse({ ok: false, error: "Injection returned no data (page may still be loading)." });
          return;
        }
        sendResponse({ ok: true, tabUrl: tab.url, tabId: tab.id, data });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }
});
