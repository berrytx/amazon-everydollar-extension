// Background pipelines:
//  1) Scan/match pipeline (runAutoStagePipeline): fresh ED probe -> target-driven
//     Amazon scan -> parallel order-detail enrichment -> match -> staged preview.
//     Read-only (no EveryDollar writes).
//  2) M2 apply pipeline (runM2ApplyPipeline): writes explicitly approved items to
//     EveryDollar (merchant + note + optional single budget allocation), with a
//     CSV backup downloaded first, a live on-page overlay in the ED tab, >=2s
//     between API calls, per-item audit entries, and fresh-read verification.
//  3) M2 revert pipeline (runM2RevertPipeline): restores the before-state of a
//     previously applied batch from the local audit log.
//
// Runs in the background service worker so it survives the popup closing
// (bringing a tab to the front dismisses the action popup).
// Loaded via importScripts("matcher.js", "stage-pipeline.js") in background.js.

const STAGE_STATUS_KEY = "autoStageStatus";
const STAGE_RESULT_KEY = "autoStageResult";
const STAGE_LOG_KEY = "autoStageLog";
const STAGE_LOG_MAX = 600;
const WRITE_STATUS_KEY = "m2WriteStatus";
const ED_WRITE_AUDIT_KEY = "edWriteAudit";
const ORDER_TITLE_CHOICE_KEY = "orderTitleChoice"; // legacy single-choice dropdown
const TXN_ITEM_CHOICE_KEY = "txnItemChoices"; // per-transaction multi-item selections
const STAGE_ORDER_TITLES_VERSION = EDMatcher.ORDER_TITLES_VERSION; // shared with background.js (single source in matcher.js)
const ED_WRITE_GAP_MS = 2200; // >=2s between EveryDollar API calls
const ED_BACKUPS_KEY = "edBackups";
const ED_BACKUP_KEEP = 5; // keep the last few backups only (storage-friendly)

const _stageSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// User-configurable settings live in chrome.storage.local under `edSettings`.
// Defaults live in matcher.js constants so they have one source of truth.
async function readEdSettings() {
  const defaults = {
    descriptionPrefix: EDMatcher.DEFAULT_DESCRIPTION_PREFIX,
    dateWindowDays: EDMatcher.DEFAULT_DATE_WINDOW_DAYS,
    hardDateWindowDays: EDMatcher.HARD_DATE_WINDOW_DAYS,
    edSince: "",
    amazonSince: "",
  };
  try {
    const got = await chrome.storage.local.get("edSettings");
    const s = got.edSettings && typeof got.edSettings === "object" ? got.edSettings : {};
    return { ...defaults, ...s };
  } catch {
    return defaults;
  }
}

let _stageLogChain = Promise.resolve();

function stageLog(level, message, extra) {
  const entry = { t: new Date().toISOString(), level: level || "info", message: String(message) };
  if (extra !== undefined && extra !== null) entry.extra = extra;
  try {
    console.log(`[ed-ext] ${entry.t} ${entry.level.toUpperCase()} ${entry.message}`, extra === undefined ? "" : extra);
  } catch {}
  _stageLogChain = _stageLogChain.then(async () => {
    try {
      const got = await chrome.storage.local.get(STAGE_LOG_KEY);
      const arr = Array.isArray(got[STAGE_LOG_KEY]) ? got[STAGE_LOG_KEY] : [];
      arr.push(entry);
      if (arr.length > STAGE_LOG_MAX) arr.splice(0, arr.length - STAGE_LOG_MAX);
      await chrome.storage.local.set({ [STAGE_LOG_KEY]: arr });
    } catch {}
  });
  return _stageLogChain;
}

async function stageSetStatus(patch) {
  try {
    const got = await chrome.storage.local.get(STAGE_STATUS_KEY);
    const cur =
      got[STAGE_STATUS_KEY] && typeof got[STAGE_STATUS_KEY] === "object" ? got[STAGE_STATUS_KEY] : {};
    const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    await chrome.storage.local.set({ [STAGE_STATUS_KEY]: next });
    return next;
  } catch {
    return patch;
  }
}

async function writeSetStatus(patch) {
  try {
    const got = await chrome.storage.local.get(WRITE_STATUS_KEY);
    const cur =
      got[WRITE_STATUS_KEY] && typeof got[WRITE_STATUS_KEY] === "object" ? got[WRITE_STATUS_KEY] : {};
    const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    await chrome.storage.local.set({ [WRITE_STATUS_KEY]: next });
    return next;
  } catch {
    return patch;
  }
}

function stageTimestamp() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
}

function setBadge(text, color, title) {
  try {
    if (chrome.action && chrome.action.setBadgeText) chrome.action.setBadgeText({ text: String(text || "") });
    if (chrome.action && chrome.action.setBadgeBackgroundColor) {
      chrome.action.setBadgeBackgroundColor({ color: color || "#1a56db" });
    }
    if (chrome.action && chrome.action.setTitle) {
      chrome.action.setTitle({ title: title || "Amazon to EveryDollar" });
    }
  } catch {}
}

async function showEdOverlay(tabId, state) {
  if (!tabId) return;
  try {
    await injectMain(tabId, pageShowOverlay, [state]);
  } catch {}
}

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

function orderTitleKey(t) {
  return String(t || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[\s,.;:]+$/g, "");
}

function cleanOrderTitles(titles) {
  const arr = Array.isArray(titles) ? titles : [];
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    if (!raw || isNoiseOrderTitle(raw)) continue;
    const t = String(raw).replace(/\s+/g, " ").trim();
    if (!t) continue;
    const key = orderTitleKey(t);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

// Keep per-item prices aligned with the cleaned title list. Accepts items as
// [{title, price, priceCents}] and drops entries whose title was filtered out.
function cleanOrderItems(titles, items) {
  const byTitle = new Map();
  for (const raw of Array.isArray(items) ? items : []) {
    const title = typeof raw === "string" ? raw : raw && raw.title;
    if (!title) continue;
    const key = orderTitleKey(title);
    if (!key || byTitle.has(key)) continue;
    const price = raw && typeof raw === "object" && raw.price ? String(raw.price) : null;
    const priceCents =
      raw && typeof raw === "object" && Number.isFinite(Number(raw.priceCents))
        ? Number(raw.priceCents)
        : null;
    byTitle.set(key, { price, priceCents });
  }
  return (Array.isArray(titles) ? titles : []).map((title) => {
    const hit = byTitle.get(orderTitleKey(title));
    return {
      title,
      price: hit ? hit.price : null,
      priceCents: hit ? hit.priceCents : null,
    };
  });
}

// Mirror of popup.persistAmazonScan — stores scans + orders under the shared keys.
async function persistAmazonScan(scan) {
  if (!scan) return;
  const key = scan.pageType || "unknown";
  const got = await chrome.storage.local.get(["amazonScans", "amazonOrders"]);
  const scans = got.amazonScans || {};
  const orders = got.amazonOrders || {};
  scans[key] = scan;
  if (key === "order-details" && scan.detail && scan.detail.orderId) {
    const prev = orders[scan.detail.orderId] || {};
    const detailTitles = cleanOrderTitles(
      scan.detail.titles && scan.detail.titles.length ? scan.detail.titles : prev.titles || []
    );
    const rawItems =
      scan.detail.items && scan.detail.items.length ? scan.detail.items : prev.items || [];
    orders[scan.detail.orderId] = {
      ...prev,
      titles: detailTitles,
      items: cleanOrderItems(detailTitles, rawItems),
      placedDate: scan.detail.placedDate || prev.placedDate || null,
      href: scan.href || prev.href || null,
      titlesClean: true,
      titlesVersion: STAGE_ORDER_TITLES_VERSION,
    };
  }
  if (key === "orders") {
    for (const o of scan.orders || []) {
      if (o.orderId) {
        const prev = orders[o.orderId] || {};
        const oTitles = cleanOrderTitles(o.titles && o.titles.length ? o.titles : prev.titles || []);
        orders[o.orderId] = {
          ...prev,
          titles: oTitles,
          items: cleanOrderItems(oTitles, prev.items || []),
          placedDate: o.placedDate || prev.placedDate || null,
          href: o.orderHref || prev.href || null,
          titlesClean: true,
          titlesVersion: STAGE_ORDER_TITLES_VERSION,
        };
      }
    }
  }
  if (key === "payments-transactions") {
    for (const r of scan.paymentsRows || []) {
      if (r.orderId && r.orderHref) {
        orders[r.orderId] = { ...(orders[r.orderId] || {}), href: r.orderHref };
      }
    }
  }
  await chrome.storage.local.set({ amazonScans: scans, amazonOrders: orders });
}

async function computeMatchFrom(scan, edData) {
  if (!edData) return { ok: false, error: "Missing EveryDollar probe." };
  const settings = await readEdSettings();
  const transBody = edData.transactions && edData.transactions.body;
  if (!transBody) {
    return { ok: false, error: "EveryDollar probe has no transactions body — re-run the probe." };
  }
  const transactions = EDMatcher.normalizeEdTransactions(transBody, {
    descriptionPrefix: settings.descriptionPrefix,
  });
  const targets = EDMatcher.newAmazonTargets(transBody, {
    descriptionPrefix: settings.descriptionPrefix,
  });
  if (!scan && targets.length) {
    return { ok: false, error: "Missing Amazon payments scan." };
  }
  const got = await chrome.storage.local.get("amazonOrders");
  const orders = got.amazonOrders || {};
  // Drop any old non-title entries captured before the title filter existed.
  for (const o of Object.values(orders)) {
    if (o && Array.isArray(o.titles)) {
      o.titles = cleanOrderTitles(o.titles);
      o.items = cleanOrderItems(o.titles, o.items || []);
    }
  }
  const charges = scan ? EDMatcher.normalizeAmazonCharges(scan) : [];
  if (targets.length && !charges.length) {
    return { ok: false, error: "Amazon scan has 0 charge rows — re-scan payments transactions." };
  }
  const res = EDMatcher.matchTransactions({
    transactions,
    charges,
    orders,
    dateWindowDays: Number(settings.dateWindowDays) || EDMatcher.DEFAULT_DATE_WINDOW_DAYS,
    hardWindowDays: Number(settings.hardDateWindowDays) || EDMatcher.HARD_DATE_WINDOW_DAYS,
    descriptionPrefix: settings.descriptionPrefix,
  });
  return { ok: true, res, orders, scan, edData, targets };
}

function pendingEnrichIdsFrom(res, orders) {
  const seen = new Set();
  const ids = [];
  const orderMap = orders || {};
  for (const p of (res && res.proposals) || []) {
    if (p.status === "skipped_allocated") continue;
    const m = p.match;
    if (!m || !m.orderId || m.kind !== "product") continue;
    if (seen.has(m.orderId)) continue;
    const order = orderMap[m.orderId];
    // Treat existing titles as authoritative only if they were parsed by the
    // current parser version. Otherwise re-fetch the order page once, even if
    // the stale order record already has (wrong/extra) titles.
    const fresh =
      order &&
      order.titlesClean === true &&
      order.titlesVersion === STAGE_ORDER_TITLES_VERSION &&
      Array.isArray(order.titles) &&
      order.titles.length > 0;
    if (fresh) continue;
    seen.add(m.orderId);
    ids.push(m.orderId);
  }
  return ids;
}

async function downloadDataUrlViaDownloads(url, filename) {
  return await chrome.downloads.download({
    url,
    filename,
    saveAs: false,
    conflictAction: "uniquify",
  });
}

async function downloadJsonViaDownloads(obj, filename) {
  const json = JSON.stringify(obj, null, 2);
  const url = "data:application/json;charset=utf-8," + encodeURIComponent(json);
  return await downloadDataUrlViaDownloads(url, filename);
}

function csvCell(v) {
  const s = v == null ? "" : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function buildEdBackupCsv(transactions) {
  const header = ["txnId", "date", "merchant", "amountCents", "note", "allocationCount", "allocationsJson"];
  const lines = [header.join(",")];
  for (const t of transactions || []) {
    if (!t || t.deletedAt) continue;
    const allocs = Array.isArray(t.allocations) ? t.allocations : [];
    lines.push(
      [
        csvCell(t.id),
        csvCell(t.date),
        csvCell(t.merchant),
        csvCell(t.amount),
        csvCell(t.note),
        csvCell(allocs.length),
        csvCell(JSON.stringify(allocs)),
      ].join(",")
    );
  }
  return lines.join("\r\n") + "\r\n";
}

// Store the pre-write backup inside extension storage instead of downloading a
// file every time. Keeps only the most recent ED_BACKUP_KEEP backups.
async function saveEdBackup(batchId, filename, transactions) {
  const csv = buildEdBackupCsv(transactions);
  const got = await chrome.storage.local.get(ED_BACKUPS_KEY);
  let arr = Array.isArray(got[ED_BACKUPS_KEY]) ? got[ED_BACKUPS_KEY] : [];
  const count = (transactions || []).filter((t) => t && !t.deletedAt).length;
  arr.push({ batchId, filename, ts: new Date().toISOString(), count, csv });
  if (arr.length > ED_BACKUP_KEEP) arr = arr.slice(arr.length - ED_BACKUP_KEEP);
  await chrome.storage.local.set({ [ED_BACKUPS_KEY]: arr });
  return { filename, count };
}

let _autoStageRunning = false;
let _m2WriteRunning = false;
let _stageKeepAliveTimer = null;

// Keep the MV3 service worker alive while a pipeline runs.
function startStageKeepAlive() {
  stopStageKeepAlive();
  _stageKeepAliveTimer = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
    } catch {}
  }, 15000);
}
function stopStageKeepAlive() {
  if (_stageKeepAliveTimer) {
    clearInterval(_stageKeepAliveTimer);
    _stageKeepAliveTimer = null;
  }
}

async function readAudit() {
  try {
    const got = await chrome.storage.local.get(ED_WRITE_AUDIT_KEY);
    return Array.isArray(got[ED_WRITE_AUDIT_KEY]) ? got[ED_WRITE_AUDIT_KEY] : [];
  } catch {
    return [];
  }
}

async function saveAudit(audit) {
  const trimmed = audit.length > 500 ? audit.slice(audit.length - 500) : audit;
  await chrome.storage.local.set({ [ED_WRITE_AUDIT_KEY]: trimmed });
}

// ============================================================================
// 1) SCAN + MATCH (read-only)
// ============================================================================

// Bring the user's previous tab (e.g. the extension's full-tab view) back to
// the front once a scan stops focusing the Amazon tab. Only restore when the
// currently active tab is an Amazon/EveryDollar tab, so a tab the user
// deliberately switched to is never stolen.
async function restorePriorTab(tabId) {
  if (!tabId) return;
  try {
    const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const active = activeTabs && activeTabs[0];
    if (!active || active.id === tabId) return;
    if (!/^https:\/\/(www\.)?(amazon|everydollar)\.com\//i.test(active.url || "")) return;
    await chrome.tabs.update(tabId, { active: true });
  } catch {}
}

// Re-open the toolbar popup after a pipeline finishes. Chrome dismisses the
// action popup whenever another tab is activated (which the scan does to let
// Amazon's grid lazy-load), and there was no way to bring it back until
// chrome.action.openPopup() (Chrome 127+). Silently no-ops when unsupported,
// when the full-tab view is being used (it updates itself), or when a popup is
// already open.
async function reopenActionPopup() {
  try {
    if (!chrome.action || typeof chrome.action.openPopup !== "function") return;
    const fullViewUrl = chrome.runtime.getURL("src/popup.html");
    let active = null;
    try {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      active = tabs && tabs[0] ? tabs[0] : null;
    } catch {}
    if (active && (active.url || "").startsWith(fullViewUrl)) return;
    if (chrome.runtime && typeof chrome.runtime.getContexts === "function") {
      try {
        const ctxs = await chrome.runtime.getContexts({ contextTypes: ["POPUP"] });
        if (ctxs && ctxs.length) return;
      } catch {}
    }
    await chrome.action.openPopup();
  } catch {}
}

async function runAutoStagePipeline(msg) {
  let returnTabId = null;
  try {
    const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTabs && activeTabs[0] && activeTabs[0].id != null) returnTabId = activeTabs[0].id;
  } catch {}
  if (_autoStageRunning) return { ok: false, error: "A match run is already in progress." };
  _autoStageRunning = true;
  startStageKeepAlive();
  const startedAt = new Date().toISOString();
  const warnings = [];
  const settings = await readEdSettings();
  const fail = async (error, extra) => {
    await stageLog("error", error, extra);
    await stageSetStatus({
      running: false,
      ok: false,
      error,
      warnings,
      finishedAt: new Date().toISOString(),
    });
    setBadge("!", "#b91c1c", "Amazon to EveryDollar: failed — " + String(error).slice(0, 80));
    return { ok: false, error };
  };
  try {
    await chrome.storage.local.set({ [STAGE_LOG_KEY]: [], [STAGE_RESULT_KEY]: null });
    await stageSetStatus({
      running: true,
      ok: null,
      error: null,
      step: 0,
      totalSteps: 4,
      message: "Starting…",
      startedAt,
      finishedAt: null,
      warnings: [],
      counts: null,
      filename: null,
      downloadId: null,
      downloadError: null,
    });
    setBadge("1/4", "#1a56db", "Amazon to EveryDollar: probing EveryDollar…");
    await stageLog("info", "Pipeline started", {
      minDate: msg.minDate || null,
      startDate: msg.startDate,
      endDate: msg.endDate,
    });

    // ---------- Step 1: fresh EveryDollar probe FIRST ----------
    await stageSetStatus({
      step: 1,
      message: "1/4 · Checking EveryDollar for new 'Amazon' transactions…",
    });
    await stageLog("info", "Step 1: EveryDollar probe starting (fresh, read-only)", {
      startDate: msg.startDate,
      endDate: msg.endDate,
    });
    const probe = await runEdProbe({ startDate: msg.startDate, endDate: msg.endDate });
    if (!probe || !probe.ok) {
      return await fail("EveryDollar probe failed: " + ((probe && probe.error) || "unknown error"));
    }
    const edData = { ...probe.data, capturedAt: new Date().toISOString() };
    await chrome.storage.local.set({ edProbe: edData });
    if (probe.openedTab) {
      await stageLog("info", "Step 1: opened EveryDollar budget page automatically", {
        tabUrl: probe.tabUrl,
      });
    }
    await stageLog("info", "Step 1: EveryDollar probe complete", {
      tabUrl: probe.tabUrl,
      openedTab: !!probe.openedTab,
      csrfPresent: edData.csrfPresent,
      transactionsStatus: edData.transactions && edData.transactions.status,
      budgetStatus: edData.budget && edData.budget.status,
      budgetsStatus: edData.budgets && edData.budgets.status,
      errors: edData.errors || [],
    });
    const transBody = edData.transactions && edData.transactions.body;
    if (!transBody) {
      return await fail("EveryDollar probe has no transactions body — re-run the probe.");
    }

    const allEd = EDMatcher.normalizeEdTransactions(transBody, {
      descriptionPrefix: settings.descriptionPrefix,
    });
    const targets = EDMatcher.newAmazonTargets(transBody, {
      descriptionPrefix: settings.descriptionPrefix,
    });
    const targetList = targets.map((t) => ({
      txnId: t.id,
      date: t.date,
      amountCents: t.amountCents,
      merchant: t.merchant,
    }));
    await stageLog("info", "Step 1: classified EveryDollar Amazon rows", {
      amazonRows: allEd.length,
      newPlainAmazonTargets: targetList.length,
      skippedAlreadyMatched: allEd.filter((t) => t.isUnassigned && t.alreadyNamed).length,
      skippedAllocated: allEd.filter((t) => !t.isUnassigned).length,
      skippedNotTarget: allEd.filter((t) => t.isUnassigned && !t.alreadyNamed && !t.isPlainAmazon).length,
      targets: targetList.slice(0, 30).map((t) => `${t.date} ${t.amountCents} ${t.txnId.slice(0, 8)}`),
    });

    // ---------- Step 2: target-driven Amazon scan (skipped when nothing to find) ----------
    const HARD_DAYS =
      Number(settings.hardDateWindowDays) || EDMatcher.HARD_DATE_WINDOW_DAYS;
    let scanData = null;
    let scanRes = null;
    const amazonScanSkipped = targets.length === 0;
    if (amazonScanSkipped) {
      await stageSetStatus({
        step: 2,
        message: "2/4 · No new plain-'Amazon' transactions in EveryDollar — skipping the Amazon scan.",
      });
      await stageLog(
        "info",
        "Step 2: Amazon scan skipped — no new unassigned plain 'Amazon' transactions to hunt for"
      );
    } else {
      const DAY = 24 * 3600 * 1000;
      let earliestMs = null;
      for (const t of targets) {
        const ms = Date.parse(t.date + "T00:00:00Z");
        if (!isNaN(ms) && (earliestMs === null || ms < earliestMs)) earliestMs = ms;
      }
      let targetMinDate = null;
      if (earliestMs !== null) {
        targetMinDate = new Date(earliestMs - HARD_DAYS * DAY).toISOString().slice(0, 10);
      }
      const effectiveMinDate =
        msg.minDate && targetMinDate ? (msg.minDate > targetMinDate ? msg.minDate : targetMinDate) : msg.minDate || targetMinDate;
      setBadge("2/4", "#1a56db", "Amazon to EveryDollar: scanning Amazon Transactions…");
      await stageSetStatus({
        step: 2,
        message: `2/4 · Scanning Amazon Transactions for ${targets.length} new 'Amazon' txn(s) (stops early once all are found)…`,
      });
      await stageLog("info", "Step 2: target-driven Amazon scan starting", {
        targets: targetList.map((t) => `${t.date} ${t.amountCents}`),
        targetMinDate,
        userMinDate: msg.minDate || null,
        effectiveMinDate,
      });
      scanRes = await runAmazonScan({
        minDate: effectiveMinDate || null,
        activate: true,
        targets: targets.map((t) => ({ date: t.date, amountCents: t.amountCents })),
      });
      if (!scanRes || !scanRes.ok) {
        return await fail("Amazon scan failed: " + ((scanRes && scanRes.error) || "unknown error"));
      }
      if (scanRes.openedTab) {
        await stageLog(
          "info",
          "Step 2: opened Amazon Your Payments > Transactions automatically (page was not open)",
          { tabUrl: scanRes.tabUrl }
        );
      }
      scanData = scanRes.data;
      if (!scanData || scanData.pageType !== "payments-transactions") {
        return await fail(
          `Amazon scan saw page type '${(scanData && scanData.pageType) || "unknown"}' after auto-opening ${"https://www.amazon.com/cpe/yourpayments/transactions"} — it may have redirected to sign-in. Log in to Amazon and click again.`,
          { href: scanData && scanData.href }
        );
      }
      await persistAmazonScan(scanData);
      const rowCount = (scanData.paymentsRows || []).length;
      await stageLog("info", "Step 2: Amazon scan complete", {
        tabUrl: scanRes.tabUrl,
        openedTab: !!scanRes.openedTab,
        href: scanData.href,
        rows: rowCount,
        scroll: scanData.scroll || null,
        diag: scanData.diag || null,
        scanErrors: scanData.errors || [],
      });
      if (scanData.scroll && scanData.scroll.stopReason === "no-more-rows") {
        warnings.push(
          `Amazon auto-scroll stopped with 'no-more-rows' after ${scanData.scroll.passes} pass(es) — only ${rowCount} payment row(s) captured (wanted history back to ${effectiveMinDate || "?"}). Keep the Amazon tab in front and check the page has more history loaded.`
        );
      }
    }

    // ---------- Step 3: match + parallel title enrichment ----------
    let m = null;
    const attempted = new Set();
    for (let round = 0; round < 6; round++) {
      m = await computeMatchFrom(scanData, edData);
      if (!m.ok) return await fail(m.error);
      const all = m.res.proposals || [];
      const pending = pendingEnrichIdsFrom(m.res, m.orders);
      const todo = pending.filter((id) => !attempted.has(id)).slice(0, 20);
      await stageLog("info", `Step 3 round ${round + 1}: matching done`, {
        proposed: all.filter((p) => p.status === "proposed").length,
        needsReview: all.filter((p) => p.status === "needs_review").length,
        unmatched: all.filter((p) => p.status === "unmatched").length,
        skippedAllocated: all.filter((p) => p.status === "skipped_allocated").length,
        skippedAlreadyMatched: all.filter((p) => p.status === "skipped_already_matched").length,
        skippedNotTarget: all.filter((p) => p.status === "skipped_not_target").length,
        pendingTitles: pending.length,
        toFetchThisRound: todo.length,
      });
      if (!todo.length) break;
      setBadge("3/4", "#1a56db", `Amazon to EveryDollar: fetching ${todo.length} order page(s)…`);
      await stageSetStatus({
        step: 3,
        message: `3/4 · Fetching order details for ${todo.length} of ${pending.length} order(s) in parallel…`,
      });
      todo.forEach((id) => attempted.add(id));
      try {
        const er = await runAmazonEnrichOrders({ orderIds: todo, concurrency: 12 });
        if (!er || !er.ok) {
          const e = "enrich failed: " + ((er && er.error) || "unknown error");
          warnings.push(e);
          await stageLog("warn", `Step 3 round ${round + 1}: ${e}`, er);
        } else {
          const okIds = Object.keys(er.results || {}).length;
          await stageLog("info", `Step 3 round ${round + 1}: enriched ${okIds}/${todo.length} order(s)`, {
            orderIds: todo,
            errors: er.errors || [],
            concurrency: er.concurrency,
          });
          if (er.errors && er.errors.length) {
            warnings.push("enrich: " + er.errors.slice(0, 3).join("; "));
          }
          if (!okIds && !pending.some((id) => !attempted.has(id))) break;
        }
      } catch (e) {
        const err = "enrich failed: " + String(e);
        warnings.push(err);
        await stageLog("error", `Step 3 round ${round + 1}: ${err}`);
        break;
      }
    }
    m = await computeMatchFrom(scanData, edData);
    if (!m.ok) return await fail(m.error);

    // Apply the user's saved item choices: legacy per-order single choice first
    // (it reorders titles so the old choice is the default), then the newer
    // per-transaction multi-item selections (which take precedence).
    try {
      const gotChoice = await chrome.storage.local.get([ORDER_TITLE_CHOICE_KEY, TXN_ITEM_CHOICE_KEY]);
      EDMatcher.applyOrderTitleChoices(m.res, gotChoice[ORDER_TITLE_CHOICE_KEY] || {});
      EDMatcher.applyItemChoices(m.res, gotChoice[TXN_ITEM_CHOICE_KEY] || {});
    } catch {}

    // ---------- Step 4: build staged preview ----------
    setBadge("4/4", "#1a56db", "Amazon to EveryDollar: building matches…");
    await stageSetStatus({ step: 4, message: "4/4 · Building the match list…" });
    const out = EDMatcher.buildStagedOutput(m, {
      edRefreshed: true,
      amazonRescanned: !amazonScanSkipped,
      amazonScanSkipped,
      amazonScanSkippedReason: amazonScanSkipped
        ? "no new unassigned plain 'Amazon' transactions in EveryDollar — Amazon grid not scanned"
        : null,
      descriptionPrefix: settings.descriptionPrefix,
      dateWindowDays: Number(settings.dateWindowDays) || EDMatcher.DEFAULT_DATE_WINDOW_DAYS,
    });
    out.targets = m.targets
      ? m.targets.map((t) => ({ txnId: t.id, date: t.date, amountCents: t.amountCents, merchant: t.merchant }))
      : [];
    if (warnings.length) out.warnings = warnings;

    const budget = {
      ...EDMatcher.extractBudgetItems(edData.budget && edData.budget.body),
      capturedAt: new Date().toISOString(),
    };
    if (budget.items.length) {
      try {
        await chrome.storage.local.set({ edBudget: budget });
      } catch {}
    }

    // Result stays in extension storage; no automatic file download.
    const filename = null;
    const downloadId = null;
    const downloadError = null;

    const result = {
      generatedAt: new Date().toISOString(),
      out,
      res: m.res,
      orders: m.orders || {},
      budget,
      scanInfo: scanRes ? { tabUrl: scanRes.tabUrl, data: scanData } : null,
      edInfo: { tabUrl: probe.tabUrl, data: edData },
      warnings,
      filename,
      downloadId,
      downloadError,
    };
    await chrome.storage.local.set({ [STAGE_RESULT_KEY]: result });

    const ready = (out.staged || []).length;
    const finalMessage =
      ready > 0
        ? `Found ${ready} Amazon match${ready === 1 ? "" : "es"} to review.`
        : "No new Amazon matches found — nothing to review.";
    setBadge(ready > 0 ? String(ready) : "✓", ready > 0 ? "#15803d" : "#6b7280", "Amazon to EveryDollar: " + finalMessage);
    await stageSetStatus({
      running: false,
      ok: true,
      error: null,
      step: 4,
      message: finalMessage,
      finishedAt: new Date().toISOString(),
      warnings,
      counts: out.counts,
      filename,
      downloadId,
      downloadError,
    });
    await stageLog("info", "Match run finished", out.counts);
    return { ok: true, filename, downloadId, counts: out.counts };
  } catch (e) {
    const error = String(e && e.stack ? e.stack : e);
    return await fail("Pipeline crashed: " + error);
  } finally {
    _autoStageRunning = false;
    stopStageKeepAlive();
    await restorePriorTab(returnTabId);
    // Give the tab switch a beat, then bring the popup back so the user can
    // review the results without clicking the toolbar icon again.
    await _stageSleep(200);
    await reopenActionPopup();
  }
}

// Reload the EveryDollar tab in place after a write batch so its SPA fetches
// the updated data. Never activates the tab: focus stays wherever it was.
async function forceRefreshEdBudgetTab(tabId) {
  if (!tabId) return false;
  try {
    await chrome.tabs.reload(tabId, { bypassCache: true });
  } catch (e) {
    await stageLog("warn", "Could not force-refresh EveryDollar tab: " + String(e));
    return false;
  }
  // Give the browser a moment to start navigating, then wait (without
  // focusing the tab) until the reloaded page finishes loading.
  await _stageSleep(350);
  const start = Date.now();
  while (Date.now() - start < 20000) {
    try {
      const t = await chrome.tabs.get(tabId);
      if (t && t.status === "complete") {
        await _stageSleep(800); // let the budget SPA finish booting
        return true;
      }
    } catch {
      return false;
    }
    await _stageSleep(350);
  }
  return false;
}

// ============================================================================
// 2) M2 APPLY (writes approved items to EveryDollar)
// ============================================================================

async function runM2ApplyPipeline(msg) {
  msg = msg || {};
  if (_m2WriteRunning) return { ok: false, error: "A write/revert is already running." };
  const items = (Array.isArray(msg.items) ? msg.items : []).filter(
    (it) => it && it.txnId && typeof it.merchant === "string" && it.merchant.trim()
  );
  if (!items.length) return { ok: false, error: "No approved items to apply." };

  _m2WriteRunning = true;
  startStageKeepAlive();
  const batchId = "batch-" + stageTimestamp();
  const startedAt = new Date().toISOString();
  let edTabId = null;

  const overlayItems = () =>
    items.map((it, i) => {
      const r = writeResults[i];
      return {
        label: `${it.date || ""} · ${it.merchant}${it.amountCents != null ? " · $" + (Math.abs(it.amountCents) / 100).toFixed(2) : ""}`,
        detail:
          r && r.ok
            ? `${r.verified === true ? "Updated ✓" : r.verified === false ? "Updated ⚠ check in EveryDollar" : "Updated"}`
            : r
            ? `Couldn't update${r.error ? " — " + String(r.error).replace(/\s*\(HTTP \d+\)/gi, "").slice(0, 120) : ""}`
            : "Pending…",
        state: r ? (r.ok ? "done" : "failed") : "pending",
      };
    });
  const writeResults = [];

  try {
    await writeSetStatus({
      running: true,
      ok: null,
      kind: "apply",
      batchId,
      total: items.length,
      done: 0,
      failed: 0,
      results: [],
      message: "Preparing…",
      startedAt,
      finishedAt: null,
      backupFilename: null,
      error: null,
    });
    setBadge("…", "#1a56db", "Amazon to EveryDollar: applying changes…");
    await stageLog("info", `Apply started: ${items.length} approved item(s)`, {
      batchId,
      txnIds: items.map((it) => it.txnId),
    });

    // Ensure the EveryDollar tab exists, but leave focus where it is (on the
    // extension) while writes and the final refresh happen in the background.
    let ensured;
    try {
      ensured = await ensureEdBudgetTab();
      edTabId = ensured.tab && ensured.tab.id;
      if (edTabId) {
        // Do not activate the EveryDollar tab: applying from the extension
        // must keep focus on the extension.
        await _stageSleep(300);
      }
    } catch (e) {
      await stageLog("warn", "Apply: could not ensure EveryDollar tab: " + String(e));
    }
    if (!edTabId) {
      const err = "No usable EveryDollar budget tab — log in to EveryDollar and try again.";
      await writeSetStatus({ running: false, ok: false, error: err, finishedAt: new Date().toISOString(), message: err });
      setBadge("!", "#b91c1c", "Amazon to EveryDollar: failed");
      return { ok: false, error: err };
    }

    // Fresh read before writing: captures the before-state and builds the CSV backup.
    await writeSetStatus({ message: "Saving a local backup before any write…" });
    await showEdOverlay(edTabId, {
      heading: "Amazon to EveryDollar",
      message: "Starting… saving a local backup before writing.",
      progressText: "Preparing",
      doneCount: 0,
      total: items.length,
      items: [],
    });
    let beforeProbe = null;
    try {
      beforeProbe = await runEdProbe({ startDate: msg.startDate, endDate: msg.endDate });
    } catch {}
    let beforeList = [];
    if (beforeProbe && beforeProbe.ok) {
      const bb =
        beforeProbe.data && beforeProbe.data.transactions && beforeProbe.data.transactions.body;
      beforeList = bb && Array.isArray(bb.transactions) ? bb.transactions : [];
      try {
        await chrome.storage.local.set({
          edProbe: { ...beforeProbe.data, capturedAt: new Date().toISOString() },
        });
      } catch {}
    } else {
      const gotEd = await chrome.storage.local.get("edProbe");
      const bb =
        gotEd.edProbe && gotEd.edProbe.transactions && gotEd.edProbe.transactions.body;
      beforeList = bb && Array.isArray(bb.transactions) ? bb.transactions : [];
    }
    const rawById = new Map();
    for (const t of beforeList) if (t && t.id) rawById.set(t.id, t);

    const backupFilename = `ed-backup-${stageTimestamp()}.csv`;
    try {
      const saved = await saveEdBackup(batchId, backupFilename, beforeList);
      await stageLog("info", "Apply: local backup saved before writes", {
        filename: backupFilename,
        batchId,
        transactions: saved.count,
      });
      await writeSetStatus({ backupFilename });
    } catch (e) {
      const err = "Could not save the local backup — aborting before any write: " + String(e);
      await stageLog("error", "Apply: " + err);
      await writeSetStatus({ running: false, ok: false, error: err, finishedAt: new Date().toISOString(), message: err });
      setBadge("!", "#b91c1c", "Amazon to EveryDollar: backup failed");
      await showEdOverlay(edTabId, {
        heading: "Amazon to EveryDollar",
        message: "Stopped: the local backup could not be saved. Nothing was written.",
        done: true,
        items: [],
      });
      return { ok: false, error: err };
    }

    const audit = await readAudit();
    let feedback = [];

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const stepLabel = `Updating ${i + 1}/${items.length}: ${it.merchant}`;
      await writeSetStatus({ message: stepLabel, done: i });
      setBadge(`${i + 1}/${items.length}`, "#1a56db", "Amazon to EveryDollar: " + stepLabel);
      await showEdOverlay(edTabId, {
        heading: "Amazon to EveryDollar: applying changes",
        message: stepLabel,
        progressText: `${i} of ${items.length} done` + (feedback.length ? " · " + feedback.slice(-2).join("; ") : ""),
        doneCount: i,
        total: items.length,
        items: overlayItems(),
      });
      await stageLog("info", `Apply: writing ${i + 1}/${items.length}`, {
        txnId: it.txnId,
        date: it.date,
        merchant: it.merchant,
        notePreview: String(it.note || "").slice(0, 80),
        allocation: it.allocation ? it.allocation.label || it.allocation.budgetItemId : null,
      });

      let wr = null;
      let errMsg = null;
      try {
        wr = await injectMain(edTabId, pageUpdateTransaction, [
          {
            txnId: it.txnId,
            merchant: it.merchant,
            note: it.note != null ? it.note : null,
            allocation: it.allocation && it.allocation.budgetItemId ? it.allocation : null,
            rawTransaction: rawById.get(it.txnId) || null,
          },
        ]);
      } catch (e) {
        errMsg = String(e);
      }
      const ok = !!(wr && wr.success);
      if (!ok && !errMsg) {
        errMsg = (wr && wr.errors && wr.errors[0]) || "write failed (no response)";
      }
      const entry = {
        id: `${batchId}-${i + 1}`,
        batchId,
        ts: new Date().toISOString(),
        kind: "apply",
        txnId: it.txnId,
        orderId: it.orderId || null,
        date: it.date || null,
        amountCents: it.amountCents != null ? it.amountCents : null,
        before: (wr && wr.before) || null,
        after: {
          merchant: it.merchant,
          note: it.note != null ? it.note : null,
          allocationRequested: it.allocation || null,
        },
        putStatus: wr && wr.putStatus != null ? wr.putStatus : null,
        ok,
        error: ok ? null : errMsg,
        responsePreview: (wr && wr.responsePreview ? String(wr.responsePreview) : "").slice(0, 1000),
        reverted: false,
      };
      if (wr && wr.before && wr.before.allocations) {
        entry.before.allocations = wr.before.allocations;
      }
      if (ok && it.allocation && it.allocation.budgetItemId) {
        entry.after.allocations = [
          {
            amount: it.amountCents != null ? it.amountCents : (wr.before && wr.before.amount),
            budgetId: it.allocation.budgetId || null,
            budgetItemId: it.allocation.budgetItemId,
            label: it.allocation.label || null,
            transactionId: "urn:everydollar:budget:transaction:" + it.txnId,
            whole: true,
          },
        ];
      } else if (ok) {
        entry.after.allocations = (wr && wr.before && wr.before.allocations) || [];
      }
      audit.push(entry);
      const res = {
        txnId: it.txnId,
        date: it.date || null,
        amountCents: it.amountCents != null ? it.amountCents : null,
        merchant: it.merchant,
        orderId: it.orderId || null,
        ok,
        putStatus: wr && wr.putStatus != null ? wr.putStatus : null,
        error: ok ? null : errMsg,
        getStatus: wr && wr.get ? wr.get.status : null,
        attempts: wr && wr.attempts ? wr.attempts : [],
        before: wr && wr.before ? { merchant: wr.before.merchant, note: wr.before.note } : null,
      };
      writeResults[i] = res;
      if (ok) feedback.push(`${it.date || ""} ${it.merchant}`);
      await stageLog(
        ok ? "info" : "error",
        ok
          ? `Apply: updated ${i + 1}/${items.length} (${it.date || "?"} ${it.merchant})`
          : `Apply: FAILED ${i + 1}/${items.length} (${it.txnId}) — ${errMsg}`,
        ok
          ? { txnId: it.txnId, putStatus: res.putStatus, allocationMode: wr && wr.allocationMode }
          : {
              txnId: it.txnId,
              getStatus: res.getStatus,
              putStatus: res.putStatus,
              attempts: (res.attempts || []).map((a) => ({
                label: a.label,
                method: a.method,
                status: a.status,
                ok: a.ok,
                responsePreview: (a.responsePreview || "").slice(0, 300),
              })),
            }
      );
      await saveAudit(audit);
      const doneN = i + 1;
      const failedN = writeResults.filter((r) => r && !r.ok).length;
      await writeSetStatus({ done: doneN, failed: failedN, results: writeResults.slice() });
      await showEdOverlay(edTabId, {
        heading: "Amazon to EveryDollar: applying changes",
        message: ok ? `Updated ${it.merchant}` : `Failed: ${it.merchant} — ${String(errMsg || "").slice(0, 90)}`,
        progressText: `${doneN} of ${items.length} done` + (failedN ? ` · ${failedN} failed` : "") + (feedback.length ? " · last: " + feedback[feedback.length - 1] : ""),
        doneCount: doneN,
        total: items.length,
        items: overlayItems(),
      });
      // Rate limit: >=2s between EveryDollar write calls.
      if (i < items.length - 1) await _stageSleep(ED_WRITE_GAP_MS);
    }

    // Fresh-read verification after the last write.
    await _stageSleep(ED_WRITE_GAP_MS);
    await writeSetStatus({ message: "Verifying updates with a fresh EveryDollar read…" });
    let verification = { probeOk: false, checkedAt: new Date().toISOString(), allOk: false };
    try {
      const vp = await runEdProbe({ startDate: msg.startDate, endDate: msg.endDate });
      if (vp && vp.ok) {
        const vb = vp.data && vp.data.transactions && vp.data.transactions.body;
        const vlist = vb && Array.isArray(vb.transactions) ? vb.transactions : [];
        const byId = new Map();
        for (const t of vlist) if (t && t.id) byId.set(t.id, t);
        const norm = (s) => String(s == null ? "" : s).replace(/\r\n/g, "\n");
        let allOk = true;
        for (let i = 0; i < items.length; i++) {
          const r = writeResults[i];
          if (!r || !r.ok) continue;
          const it = items[i];
          const found = byId.get(it.txnId) || null;
          const merchantOk = !!found && found.merchant === it.merchant;
          const noteOk = !!found && norm(found.note) === norm(it.note != null ? it.note : "");
          let allocOk = true;
          if (it.allocation && it.allocation.budgetItemId) {
            const fa = found && Array.isArray(found.allocations) ? found.allocations : [];
            allocOk = fa.length === 1 && fa[0].budgetItemId === it.allocation.budgetItemId;
          }
          const ok = !!(found && merchantOk && noteOk && allocOk);
          r.verified = ok;
          r.verification = {
            found: !!found,
            merchantOk,
            noteOk,
            allocOk,
            merchant: found ? found.merchant : null,
            allocationCount: found && Array.isArray(found.allocations) ? found.allocations.length : null,
          };
          if (!ok) allOk = false;
        }
        verification = {
          probeOk: true,
          checkedAt: new Date().toISOString(),
          allOk,
          readStatus: vp.data && vp.data.transactions ? vp.data.transactions.status : null,
        };
        try {
          await chrome.storage.local.set({
            edProbe: { ...vp.data, capturedAt: new Date().toISOString() },
          });
        } catch {}
      }
    } catch (e) {
      verification.error = String(e);
    }

    const failedN = writeResults.filter((r) => r && !r.ok).length;
    const okN = writeResults.filter((r) => r && r.ok).length;
    const verifiedN = writeResults.filter((r) => r && r.verified === true).length;
    const finalMsg =
      failedN === 0
        ? `Updated ${okN} transaction${okN === 1 ? "" : "s"}` +
          (verification.probeOk ? ` — verified in EveryDollar (${verifiedN} of ${okN}).` : " — couldn't verify in EveryDollar.")
        : `Updated ${okN}, ${failedN} couldn't be updated` +
          (verification.probeOk ? ` — verified in EveryDollar (${verifiedN} of ${okN}).` : ".");
    await stageLog(failedN === 0 ? "info" : "warn", "Apply finished: " + finalMsg, {
      batchId,
      okN,
      failedN,
      verifiedN,
      backupFilename,
    });

    // Mark staged entries executed in the saved preview result, so the review
    // list shows them as applied when the popup is reopened.
    try {
      const got = await chrome.storage.local.get(STAGE_RESULT_KEY);
      const stored = got[STAGE_RESULT_KEY];
      if (stored && stored.out && Array.isArray(stored.out.staged)) {
        for (const s of stored.out.staged) {
          const r = writeResults.find((x) => x && x.txnId === s.txnId && x.ok);
          if (r) {
            // Record the merchant/note that was actually written (a user may
            // have edited the title in the extension) so the review card shows
            // the real update after the batch, not the original suggestion.
            const applied = items.find((x) => x && x.txnId === s.txnId);
            const merchant =
              (applied && applied.merchant) || r.merchant || s.proposedDescription || null;
            const note =
              applied && applied.note != null
                ? applied.note
                : r.note != null
                ? r.note
                : s.proposedNote || null;
            s.executed = true;
            s.writeResult = {
              ok: true,
              putStatus: r.putStatus,
              verified: r.verified,
              merchant,
              note,
            };
            if (merchant) s.proposedDescription = merchant;
            if (note != null) s.proposedNote = note;
            if (s.after) {
              if (merchant) s.after.merchant = merchant;
              if (note != null) s.after.note = note;
            }
          }
        }
        stored.out.mode = "applied";
        stored.out.writesPerformed = okN;
        await chrome.storage.local.set({ [STAGE_RESULT_KEY]: stored });
      }
    } catch {}

    // Refresh EveryDollar in the background so the budget list reflects the
    // applied changes without pulling focus away from the extension.
    const refreshed = await forceRefreshEdBudgetTab(edTabId);
    const doneSuffix = refreshed
      ? " EveryDollar was refreshed automatically."
      : " Refresh EveryDollar to see the updated list.";
    await stageLog("info", "Apply: EveryDollar background refresh " + (refreshed ? "complete" : "not confirmed"), {
      edTabId,
      refreshed,
    });
    setBadge(failedN === 0 ? "✓" : "!", failedN === 0 ? "#15803d" : "#b91c1c", "Amazon to EveryDollar: " + finalMsg);
    await showEdOverlay(edTabId, {
      heading: failedN === 0 ? "Amazon to EveryDollar: done" : "Amazon to EveryDollar: finished with errors",
      message: finalMsg + doneSuffix,
      progressText: `Backup saved: ${backupFilename}`,
      doneCount: items.length,
      total: items.length,
      done: true,
      items: overlayItems(),
    });
    await writeSetStatus({
      running: false,
      ok: failedN === 0,
      kind: "apply",
      batchId,
      total: items.length,
      done: items.length,
      failed: failedN,
      results: writeResults.slice(),
      verification,
      backupFilename,
      message: finalMsg,
      error: failedN ? `${failedN} item(s) failed` : null,
      edRefreshed: refreshed,
      finishedAt: new Date().toISOString(),
    });
    return { ok: failedN === 0, batchId, done: okN, failed: failedN, verification, backupFilename, edRefreshed: refreshed };
  } catch (e) {
    const error = String(e && e.stack ? e.stack : e);
    await stageLog("error", "Apply crashed: " + error);
    await writeSetStatus({ running: false, ok: false, error: "Apply crashed: " + error, finishedAt: new Date().toISOString(), message: "Apply crashed: " + error });
    setBadge("!", "#b91c1c", "Amazon to EveryDollar: crashed");
    if (edTabId) {
      await showEdOverlay(edTabId, {
        heading: "Amazon to EveryDollar: crashed",
        message: "See the extension log. Some writes may have been applied — use Revert to restore.",
        done: true,
        items: [],
      });
    }
    return { ok: false, error };
  } finally {
    _m2WriteRunning = false;
    stopStageKeepAlive();
  }
}

// ============================================================================
// 3) M2 REVERT (restore before-state from the local audit log)
// ============================================================================

async function runM2RevertPipeline(msg) {
  msg = msg || {};
  if (_m2WriteRunning) return { ok: false, error: "A write/revert is already running." };
  const audit = await readAudit();
  const candidates = audit.map((a, idx) => ({ a, idx })).filter(({ a }) => a && a.kind === "apply" && a.ok && !a.reverted);
  if (!candidates.length) return { ok: false, error: "Nothing to revert — no applied writes found in the audit log." };
  const wantedBatch = msg && msg.batchId ? msg.batchId : candidates[candidates.length - 1].a.batchId;
  const entries = candidates.filter(({ a }) => a.batchId === wantedBatch).reverse();
  if (!entries.length) return { ok: false, error: "No applied writes found for that batch." };

  _m2WriteRunning = true;
  startStageKeepAlive();
  const revertBatchId = "revert-" + stageTimestamp();
  const startedAt = new Date().toISOString();
  const total = entries.length;
  const results = [];
  let edTabId = null;

  try {
    await writeSetStatus({
      running: true,
      ok: null,
      kind: "revert",
      batchId: wantedBatch,
      revertBatchId,
      total,
      done: 0,
      failed: 0,
      results: [],
      message: "Preparing to revert…",
      startedAt,
      finishedAt: null,
      error: null,
    });
    setBadge("…", "#1a56db", "Amazon to EveryDollar: reverting…");
    await stageLog("info", `Revert started for batch ${wantedBatch}: ${total} item(s)`, {
      revertBatchId,
      txnIds: entries.map(({ a }) => a.txnId),
    });
    try {
      const ensured = await ensureEdBudgetTab();
      edTabId = ensured.tab && ensured.tab.id;
      if (edTabId) {
        // Do not activate the EveryDollar tab: applying from the extension
        // must keep focus on the extension.
        await _stageSleep(300);
      }
    } catch {}
    if (!edTabId) {
      const err = "No usable EveryDollar budget tab — log in to EveryDollar and try again.";
      await writeSetStatus({ running: false, ok: false, error: err, message: err, finishedAt: new Date().toISOString() });
      setBadge("!", "#b91c1c", "Amazon to EveryDollar: failed");
      return { ok: false, error: err };
    }

    // Raw transaction fallback from a fresh read.
    let beforeList = [];
    try {
      const p = await runEdProbe({ startDate: msg.startDate, endDate: msg.endDate });
      if (p && p.ok) {
        const bb = p.data && p.data.transactions && p.data.transactions.body;
        beforeList = bb && Array.isArray(bb.transactions) ? bb.transactions : [];
      }
    } catch {}
    const rawById = new Map();
    for (const t of beforeList) if (t && t.id) rawById.set(t.id, t);

    const overlayItems = () =>
      entries.map(({ a }, i) => {
        const r = results[i];
        return {
          label: `${a.date || ""} · restore ${a.before && a.before.merchant ? a.before.merchant : a.txnId}`,
          detail: r
            ? r.ok
              ? `Restored${r.verified === true ? " ✓" : ""}`
              : `Couldn't restore${r.error ? " — " + String(r.error).replace(/\s*\(HTTP \d+\)/gi, "").slice(0, 120) : ""}`
            : "Pending…",
          state: r ? (r.ok ? "done" : "failed") : "pending",
        };
      });

    for (let i = 0; i < entries.length; i++) {
      const { a, idx } = entries[i];
      const before = a.before || {};
      const stepLabel = `Reverting ${i + 1}/${total}: ${before.merchant || a.txnId}`;
      await writeSetStatus({ message: stepLabel });
      setBadge(`${i + 1}/${total}`, "#1a56db", "Amazon to EveryDollar: " + stepLabel);
      await showEdOverlay(edTabId, {
        heading: "Amazon to EveryDollar: reverting changes",
        message: stepLabel,
        progressText: `${i} of ${total} done`,
        doneCount: i,
        total,
        items: overlayItems(),
      });
      await stageLog("info", `Revert: restoring ${i + 1}/${total}`, {
        txnId: a.txnId,
        merchant: before.merchant,
        notePreview: String(before.note || "").slice(0, 60),
      });
      let wr = null;
      let errMsg = null;
      try {
        wr = await injectMain(edTabId, pageUpdateTransaction, [
          {
            txnId: a.txnId,
            merchant: before.merchant,
            note: before.note !== undefined ? before.note : null,
            setAllocations: Array.isArray(before.allocations) ? before.allocations : [],
            rawTransaction: rawById.get(a.txnId) || null,
          },
        ]);
      } catch (e) {
        errMsg = String(e);
      }
      const ok = !!(wr && wr.success);
      if (!ok && !errMsg) errMsg = (wr && wr.errors && wr.errors[0]) || "revert write failed";
      results[i] = {
        txnId: a.txnId,
        date: a.date || null,
        ok,
        putStatus: wr && wr.putStatus != null ? wr.putStatus : null,
        error: ok ? null : errMsg,
      };
      if (ok) {
        a.reverted = true;
        a.revertedAt = new Date().toISOString();
        a.revertBatchId = revertBatchId;
      } else {
        a.revertError = errMsg;
      }
      await saveAudit(audit);
      await stageLog(
        ok ? "info" : "error",
        ok
          ? `Revert: restored ${i + 1}/${total} (${before.merchant || a.txnId})`
          : `Revert: FAILED ${i + 1}/${total} (${a.txnId}) — ${errMsg}`,
        ok ? { txnId: a.txnId, putStatus: results[i].putStatus } : { txnId: a.txnId }
      );
      const doneN = i + 1;
      const failedN = results.filter((r) => r && !r.ok).length;
      await writeSetStatus({ done: doneN, failed: failedN, results: results.slice() });
      await showEdOverlay(edTabId, {
        heading: "Amazon to EveryDollar: reverting changes",
        message: ok ? `Restored ${before.merchant || a.txnId}` : `Failed to restore ${a.txnId}`,
        progressText: `${doneN} of ${total} done` + (failedN ? ` · ${failedN} failed` : ""),
        doneCount: doneN,
        total,
        items: overlayItems(),
      });
      if (i < entries.length - 1) await _stageSleep(ED_WRITE_GAP_MS);
    }

    await _stageSleep(ED_WRITE_GAP_MS);
    await writeSetStatus({ message: "Verifying revert with a fresh EveryDollar read…" });
    let verification = { probeOk: false, allOk: false, checkedAt: new Date().toISOString() };
    try {
      const vp = await runEdProbe({ startDate: msg.startDate, endDate: msg.endDate });
      if (vp && vp.ok) {
        const vb = vp.data && vp.data.transactions && vp.data.transactions.body;
        const vlist = vb && Array.isArray(vb.transactions) ? vb.transactions : [];
        const byId = new Map();
        for (const t of vlist) if (t && t.id) byId.set(t.id, t);
        const norm = (s) => String(s == null ? "" : s).replace(/\r\n/g, "\n");
        let allOk = true;
        for (let i = 0; i < entries.length; i++) {
          const r = results[i];
          if (!r || !r.ok) continue;
          const { a } = entries[i];
          const before = a.before || {};
          const found = byId.get(a.txnId) || null;
          const ok =
            !!found &&
            found.merchant === before.merchant &&
            norm(found.note) === norm(before.note) &&
            (Array.isArray(before.allocations) ? (found.allocations || []).length === before.allocations.length : true);
          r.verified = ok;
          if (!ok) allOk = false;
        }
        verification = {
          probeOk: true,
          allOk,
          checkedAt: new Date().toISOString(),
          readStatus: vp.data && vp.data.transactions ? vp.data.transactions.status : null,
        };
        try {
          await chrome.storage.local.set({
            edProbe: { ...vp.data, capturedAt: new Date().toISOString() },
          });
        } catch {}
      }
    } catch (e) {
      verification.error = String(e);
    }

    const failedN = results.filter((r) => r && !r.ok).length;
    const okN = results.filter((r) => r && r.ok).length;
    const finalMsg =
      failedN === 0
        ? `Reverted ${okN} transaction${okN === 1 ? "" : "s"}` +
          (verification.probeOk ? ` — ${verification.allOk ? "verified in EveryDollar" : "check EveryDollar — values look different"}.` : ".")
        : `Reverted ${okN}, ${failedN} couldn't be restored.`;
    await stageLog(failedN === 0 ? "info" : "warn", "Revert finished: " + finalMsg, { revertBatchId, okN, failedN });

    // Clear the "executed" markers in the saved review result for transactions
    // this revert restored, so they look like they did before Apply (editable
    // and re-approvable, without the Updated ✓ pill).
    try {
      const got = await chrome.storage.local.get(STAGE_RESULT_KEY);
      const stored = got[STAGE_RESULT_KEY];
      if (stored && stored.out && Array.isArray(stored.out.staged)) {
        const restoredIds = new Set();
        for (let i = 0; i < entries.length; i++) {
          const r = results[i];
          if (r && r.ok && r.verified !== false) restoredIds.add(entries[i].a.txnId);
        }
        let changed = false;
        for (const s of stored.out.staged) {
          if (s && restoredIds.has(s.txnId) && (s.executed || s.writeResult)) {
            s.executed = false;
            delete s.writeResult;
            changed = true;
          }
        }
        const stillExecuted = stored.out.staged.filter((s) => s && s.executed).length;
        if (changed || stored.out.mode !== (stillExecuted ? "applied" : "dry-run") || stored.out.writesPerformed !== stillExecuted) {
          stored.out.mode = stillExecuted ? "applied" : "dry-run";
          stored.out.writesPerformed = stillExecuted;
          await chrome.storage.local.set({ [STAGE_RESULT_KEY]: stored });
        }
      }
    } catch {}

    const refreshed = await forceRefreshEdBudgetTab(edTabId);
    await stageLog("info", "Revert: EveryDollar background refresh " + (refreshed ? "complete" : "not confirmed"), {
      edTabId,
      refreshed,
    });
    setBadge(failedN === 0 ? "↩" : "!", failedN === 0 ? "#15803d" : "#b91c1c", "Amazon to EveryDollar: " + finalMsg);
    await showEdOverlay(edTabId, {
      heading: failedN === 0 ? "Amazon to EveryDollar: reverted" : "Amazon to EveryDollar: revert finished with errors",
      message:
        finalMsg +
        (refreshed
          ? " EveryDollar was refreshed automatically."
          : " Refresh EveryDollar to see the restored list."),
      doneCount: total,
      total,
      done: true,
      items: overlayItems(),
    });
    await writeSetStatus({
      running: false,
      ok: failedN === 0,
      kind: "revert",
      batchId: wantedBatch,
      revertBatchId,
      total,
      done: total,
      failed: failedN,
      results: results.slice(),
      verification,
      message: finalMsg,
      error: failedN ? `${failedN} item(s) failed to revert` : null,
      edRefreshed: refreshed,
      finishedAt: new Date().toISOString(),
    });
    return { ok: failedN === 0, revertBatchId, done: okN, failed: failedN, verification, edRefreshed: refreshed };
  } catch (e) {
    const error = String(e && e.stack ? e.stack : e);
    await stageLog("error", "Revert crashed: " + error);
    await writeSetStatus({ running: false, ok: false, error: "Revert crashed: " + error, message: "Revert crashed: " + error, finishedAt: new Date().toISOString() });
    setBadge("!", "#b91c1c", "Amazon to EveryDollar: revert crashed");
    return { ok: false, error };
  } finally {
    _m2WriteRunning = false;
    stopStageKeepAlive();
  }
}
