// Popup UI — user-friendly approve-first flow for Amazon to EveryDollar.
// 1) Main button runs the fresh scan + match pipeline in the background.
// 2) Results are shown as review cards: edit description, pick the item title
//    (multi-item orders), pick a budget category, approve / unapprove.
// 3) Apply writes approved items (background pipeline handles CSV backup,
//    rate limiting, on-page overlay and verification).
// 4) Revert restores the before-state of the last applied batch from the audit log.

const $ = (id) => document.getElementById(id);

const STAGE_KEYS = { status: "autoStageStatus", result: "autoStageResult", log: "autoStageLog" };
const WRITE_STATUS_KEY = "m2WriteStatus";
const ED_WRITE_AUDIT_KEY = "edWriteAudit";
const ORDER_TITLE_CHOICE_KEY = "orderTitleChoice"; // legacy single-choice dropdown
const TXN_ITEM_CHOICE_KEY = "txnItemChoices"; // per-transaction multi-item selections
const REVIEW_DRAFTS_KEY = "reviewDrafts"; // per-transaction UI edits (approve/name/budget) for cross-view sync
const THEME_KEY = "uiTheme"; // system | light | dark

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

let lastResult = null;
let reviewItems = [];
let lastAudit = [];
let lastWriteStatus = null;
let lastLog = [];
let lastBudget = { budgetId: null, month: null, items: [] };
let ordersCache = {};
let titleChoices = {};
let txnItemChoices = {};
let reviewDrafts = {};
let lastStatus = null;
let busyPolling = false;
let scanRunningLocal = false;
const draftTimers = new Map(); // txnId -> timeout id for debounced name edits
const dirtyDraftTxns = new Set(); // local draft edits not yet flushed to storage

async function storageGet(keys) {
  try {
    return await chrome.storage.local.get(keys);
  } catch {
    return {};
  }
}

async function storageSet(obj) {
  try {
    await chrome.storage.local.set(obj);
  } catch {}
}

// Draft edits are shared via chrome.storage.local so the popup and the
// expanded full-page view stay in sync. Immediate edits flush right away;
// free-text Name edits are debounced to avoid thrashing storage per keystroke.
function saveDraft(txnId, patch, { debounce = false } = {}) {
  if (!txnId) return;
  reviewDrafts[txnId] = { ...(reviewDrafts[txnId] || {}), ...patch };
  if (debounce) {
    dirtyDraftTxns.add(txnId);
    if (draftTimers.has(txnId)) clearTimeout(draftTimers.get(txnId));
    draftTimers.set(
      txnId,
      setTimeout(() => {
        draftTimers.delete(txnId);
        dirtyDraftTxns.delete(txnId);
        storageSet({ [REVIEW_DRAFTS_KEY]: reviewDrafts });
      }, 250)
    );
  } else {
    if (draftTimers.has(txnId)) {
      clearTimeout(draftTimers.get(txnId));
      draftTimers.delete(txnId);
    }
    dirtyDraftTxns.delete(txnId);
    storageSet({ [REVIEW_DRAFTS_KEY]: reviewDrafts });
  }
}

function flushDraftNow(txnId) {
  if (txnId && draftTimers.has(txnId)) {
    clearTimeout(draftTimers.get(txnId));
    draftTimers.delete(txnId);
  }
  if (txnId) dirtyDraftTxns.delete(txnId);
  storageSet({ [REVIEW_DRAFTS_KEY]: reviewDrafts });
}

// ---------- theme (System / Light / Dark) ----------

const THEME_MODES = ["system", "light", "dark"];

function applyTheme(mode) {
  const theme = THEME_MODES.includes(mode) ? mode : "system";
  const root = document.documentElement;
  if (theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", theme);
  root.style.colorScheme = theme === "system" ? "light dark" : theme;
  document.querySelectorAll(".theme-btn").forEach((btn) => {
    const active = btn.dataset.theme === theme;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
}

document.querySelectorAll(".theme-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const theme = btn.dataset.theme;
    applyTheme(theme);
    await storageSet({ [THEME_KEY]: theme });
  });
});

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function shortDate(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ""));
  if (!m) return isoDate || "?";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mi = Number(m[2]) - 1;
  return `${months[mi] || m[2]} ${Number(m[3])}`;
}

function dollars(cents) {
  const n = Number(cents);
  if (!isFinite(n)) return "?";
  const sign = n < 0 ? "-" : "+";
  return `${sign}$${(Math.abs(n) / 100).toFixed(2)}`;
}

function timestamp() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
}

function iso(d) {
  return d.toISOString().slice(0, 10);
}

function defaultRange() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  return { startDate: iso(start), endDate: iso(now) };
}

// ---------- logging ----------

function formatStageLog(entries) {
  return (entries || [])
    .map((e) => {
      const t = String(e.t || "").slice(11, 19);
      const lvl = e.level === "error" ? "ERROR" : e.level === "warn" ? "WARN " : "INFO ";
      let line = `${t} ${lvl} ${e.message || ""}`;
      if (e.extra !== undefined && e.extra !== null) {
        let ex;
        try {
          ex = typeof e.extra === "string" ? e.extra : JSON.stringify(e.extra);
        } catch {
          ex = String(e.extra);
        }
        if (ex && ex.length > 320) ex = ex.slice(0, 320) + "…";
        line += " " + ex;
      }
      return line;
    })
    .join("\n");
}

function showLog(log) {
  if (Array.isArray(log)) lastLog = log;
  const pre = $("autoLog");
  if (pre) {
    pre.classList.remove("hidden");
    pre.textContent = formatStageLog(lastLog) || "No log yet.";
  }
}

// ---------- scan progress ----------

function setMainProgressVisible(show) {
  const bar = $("progressBar");
  if (bar && bar.parentElement) bar.parentElement.classList.toggle("hidden", !show);
}

function showScanProgress(st) {
  const wrap = $("mainStatus");
  wrap.classList.remove("hidden");
  const step = st && st.step != null ? st.step : 0;
  const total = st && st.totalSteps ? st.totalSteps : 4;
  const pct = st && st.running ? Math.min(100, Math.round((step / total) * 100)) : st && st.ok ? 100 : 0;
  setMainProgressVisible(!!(st && st.running));
  $("progressBar").style.width = pct + "%";
  $("progressBar").style.background = st && st.ok === false ? "var(--red)" : "";
  $("progressBar").style.animation = st && st.ok === false ? "none" : "";
  $("mainMessage").innerHTML = st && st.error
    ? `<span class="bad">${escapeHtml(st.error)}</span>`
    : escapeHtml((st && st.message) || "Working…");
}

function showScanSummary(result, st) {
  const c = (result && result.out && result.out.counts) || {};
  const ready = c.stagedWrites != null ? c.stagedWrites : 0;
  const bits = [];
  bits.push(`<b>${ready}</b> match${ready === 1 ? "" : "es"} found`);
  if (c.skippedAlreadyMatched) bits.push(`${c.skippedAlreadyMatched} already labeled`);
  if (c.skippedAllocated) bits.push(`${c.skippedAllocated} already categorized`);
  const warnings = (result && (result.warnings || (result.out && result.out.warnings))) || [];
  const el = $("mainStatus");
  el.classList.remove("hidden");
  setMainProgressVisible(false);
  $("mainMessage").innerHTML =
    (st && st.running ? "Working…" : bits.join(" · ")) +
    (warnings.length ? ` · <span class="warn">${escapeHtml(warnings.slice(0, 2).join("; ").slice(0, 220))}</span>` : "");
}

// ---------- review items ----------

function budgetLabelFor(id) {
  const it = (lastBudget.items || []).find((x) => x.id === id);
  return it ? it.label : null;
}

function budgetOptionsHtml(selectedId) {
  const items = (lastBudget && lastBudget.items) || [];
  if (!items.length) return `<option value="">Leave unassigned (no budget list)</option>`;
  const groups = new Map();
  for (const it of items) {
    const g = it.group || "Other";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(it);
  }
  let html = `<option value="">Leave unassigned</option>`;
  for (const [g, arr] of groups) {
    html += `<optgroup label="${escapeHtml(g)}">`;
    for (const it of arr) {
      html += `<option value="${escapeHtml(it.id)}"${it.id === selectedId ? " selected" : ""}>${escapeHtml(it.label)}</option>`;
    }
    html += `</optgroup>`;
  }
  return html;
}

// Collapse duplicate/near-identical title strings so a single-line-item order
// never gets treated as multi-item just because the page exposed the same
// title link more than once.
function dedupeTitles(titles) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(titles) ? titles : []) {
    const s = String(raw || "").replace(/\s+/g, " ").trim();
    if (!s) continue;
    const key = s.toLowerCase().replace(/[\s,.;:]+$/g, "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

function titleKey(t) {
  return String(t || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[\s,.;:]+$/g, "");
}

// Match each title to its parsed price. Sources are checked in order so the
// newest parsed order record wins.
function itemsWithPrices(titles, sources) {
  const byTitle = new Map();
  for (const src of sources) {
    for (const raw of Array.isArray(src) ? src : []) {
      if (!raw) continue;
      const title = typeof raw === "string" ? raw : raw.title;
      if (!title) continue;
      const key = titleKey(title);
      if (!key || byTitle.has(key)) continue;
      const price = typeof raw === "object" && raw.price ? String(raw.price) : null;
      const priceCents =
        typeof raw === "object" && Number.isFinite(Number(raw.priceCents)) ? Number(raw.priceCents) : null;
      byTitle.set(key, { price, priceCents });
    }
  }
  return (Array.isArray(titles) ? titles : []).map((title) => {
    const hit = byTitle.get(titleKey(title));
    return {
      title,
      price: hit ? hit.price : null,
      priceCents: hit ? hit.priceCents : null,
    };
  });
}

function notePartsForTitles(orderId, titles) {
  const list = Array.isArray(titles) ? titles.filter(Boolean) : titles ? [titles] : [];
  const snippet = EDMatcher.noteSnippetForTitles(list);
  const url = EDMatcher.orderUrlFor({ orderId }, ordersCache);
  const note = snippet ? `${snippet}\n${url}` : url;
  return { snippet, url, note };
}

function recomputeItem(item) {
  const selected = Array.isArray(item.selectedTitles) ? item.selectedTitles : [];
  if (!selected.length) return;
  const desc = EDMatcher.proposedDescriptionForTitles(selected);
  if (desc) item.merchant = desc;
  item.note = notePartsForTitles(item.orderId, selected).note;
  item.noteSnippet = notePartsForTitles(item.orderId, selected).snippet;
}

function pickSelectionFor({ titles, items, txnId, amountCents, orderId }) {
  // 1) Explicit saved per-transaction multi-select choice (from either view).
  const savedTxn = txnItemChoices[txnId];
  if (Array.isArray(savedTxn) && savedTxn.length) {
    const valid = titles.filter((t) => savedTxn.includes(t));
    if (valid.length) return { selectedTitles: valid, selectionSource: "saved", suggestion: null };
  }

  // 2) Legacy per-order single choice.
  const legacy = (orderId && titleChoices[orderId]) || null;
  if (legacy && titles.includes(legacy)) {
    return { selectedTitles: [legacy], selectionSource: "saved", suggestion: null };
  }

  // 3) Pre-select the item subset most likely making up this charge: either an
  // exact subtotal match, or subtotal + a plausible sales-tax difference.
  if (titles.length > 1) {
    const suggestion = EDMatcher.suggestItemsForCharge(items, amountCents);
    if (suggestion && suggestion.indices.length) {
      const selected = titles.filter((_, idx) => suggestion.indices.includes(idx));
      if (selected.length) {
        return {
          selectedTitles: selected,
          selectionSource: suggestion.exact ? "auto-exact" : "auto-tax",
          suggestion,
        };
      }
    }
  }

  // 4) Fallback: first item only.
  return {
    selectedTitles: titles.length ? [titles[0]] : [],
    selectionSource: "default",
    suggestion: null,
  };
}

function buildReviewItems(result) {
  const out = (result && result.out) || {};
  ordersCache = (result && result.orders) || {};
  lastBudget = (result && result.budget) || { budgetId: null, month: null, items: [] };
  const staged = Array.isArray(out.staged) ? out.staged : [];
  reviewItems = staged.map((s, i) => {
    const m = s.match || {};
    let titles = dedupeTitles(m.titles);
    if (!titles.length && s.titleFull) titles = dedupeTitles([s.titleFull]);
    const orderId = m.orderId || s.orderId || null;
    const cachedOrder = orderId ? ordersCache[orderId] : null;
    const items = itemsWithPrices(titles, [
      m.items,
      s.items,
      cachedOrder && cachedOrder.items,
    ]);
    const pick = pickSelectionFor({
      titles,
      items,
      txnId: s.txnId,
      amountCents: s.amountCents,
      orderId,
    });
    const selectedTitles = pick.selectedTitles;
    const item = {
      index: i,
      txnId: s.txnId,
      date: s.date,
      amountCents: s.amountCents,
      isRefund: !!s.isRefund,
      orderId,
      titles,
      items,
      selectedTitles,
      selectionSource: pick.selectionSource,
      suggestion: pick.suggestion,
      merchant: s.proposedDescription || "",
      note: s.proposedNote || null,
      allocation: null,
      executed: !!s.executed,
      writeResult: s.writeResult || null,
      approved: !s.executed,
      confidence: s.confidence,
      before: s.before || null,
      match: m,
    };
    if (selectedTitles.length && titles.length > 1 && !s.executed) {
      // Description/note follow the chosen items (including auto-suggested ones).
      recomputeItem(item);
    }
    // Saved UI draft shared between popup and full-page views.
    const draft = reviewDrafts[s.txnId];
    if (draft && !s.executed) {
      if (typeof draft.approved === "boolean") item.approved = draft.approved;
      if (typeof draft.merchant === "string") item.merchant = draft.merchant;
      if (Object.prototype.hasOwnProperty.call(draft, "allocation")) {
        item.allocation = draft.allocation || null;
      }
    }
    item.noteSnippet = notePartsForTitles(item.orderId, selectedTitles).snippet;
    item.needsAttention = titles.length > 1 && !item.executed && pick.selectionSource !== "saved";
    return item;
  });
}

function itemAttentionLabel(it) {
  if (!it.needsAttention) return "";
  if (it.selectionSource === "auto-exact" || it.selectionSource === "auto-tax") return "Confirm items";
  return "Needs selection";
}

function itemPickerHint(it) {
  if (it.selectionSource === "auto-exact") {
    const n = it.selectedTitles.length;
    return `Pre-selected ${n} item${n === 1 ? "" : "s"} — they add up exactly to this charge. Confirm or adjust.`;
  }
  if (it.selectionSource === "auto-tax" && it.suggestion) {
    const n = it.selectedTitles.length;
    const sub = (it.suggestion.subtotalCents / 100).toFixed(2);
    const tax = (it.suggestion.taxCents / 100).toFixed(2);
    const rate = (it.suggestion.taxRate * 100).toFixed(1);
    return `Pre-selected ${n} item${n === 1 ? "" : "s"} — subtotal $${sub} plus $${tax} tax (${rate}%) matches this charge. Confirm or adjust.`;
  }
  if (it.titles.length > 1) {
    return `This order has ${it.titles.length} items — select all that apply. The Name and note update from your selection.`;
  }
  return "Select all that apply — the Name and note update from your selection.";
}

function attentionIconSvg() {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/></svg>`;
}

function itemPickerSummaryLabel(selectedCount, totalCount) {
  return `${selectedCount} of ${totalCount} selected`;
}

function itemStatusClass(it) {
  if (!it.executed) return "";
  return it.writeResult && it.writeResult.ok === false ? "failed" : "applied";
}

function renderReview() {
  const section = $("reviewSection");
  const listEl = $("reviewList");
  if (!lastResult) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");
  $("downloadPreview").disabled = false;

  // Preserve what the user is looking at when the other view syncs state.
  const prevScroll = listEl.scrollTop;
  const openDetails = new Set();
  const activeEl = document.activeElement;
  let focusState = null;
  listEl.querySelectorAll(".card").forEach((card) => {
    const details = card.querySelector("details.item-picker");
    if (details && details.open) openDetails.add(card.dataset.i);
  });
  if (activeEl && listEl.contains(activeEl)) {
    const card = activeEl.closest(".card");
    if (card) {
      focusState = {
        i: card.dataset.i,
        cls: String(activeEl.className || "").split(/\s+/)[0],
        value: activeEl.value,
        selStart: activeEl.selectionStart,
        selEnd: activeEl.selectionEnd,
      };
    }
  }

  const out = lastResult.out || {};
  const stagedCount = reviewItems.length;
  const pendingCount = reviewItems.filter((it) => !it.executed).length;
  $("reviewCountTag").textContent = stagedCount ? `${pendingCount} to apply` : "none";
  const range = (out.inputs && out.inputs.everyDollarProbe && out.inputs.everyDollarProbe.range) || {};
  $("reviewSummary").innerHTML =
    `${escapeHtml(shortDate(range.startDate))} – ${escapeHtml(shortDate(range.endDate))}` +
    (stagedCount - pendingCount ? ` · ${stagedCount - pendingCount} already updated` : "") +
    (range.startDate ? "" : "");

  if (!stagedCount) {
    listEl.innerHTML = "";
    const empty = $("reviewEmpty");
    empty.classList.remove("hidden");
    empty.textContent = "No new Amazon charges to review.";
  } else {
    $("reviewEmpty").classList.add("hidden");
    const rows = reviewItems.map((it, i) => {
      const checked = it.approved && !it.executed;
      const disabled = it.executed ? " disabled" : "";
      const selectedSet = new Set(it.selectedTitles || []);
      // Only show the item checklist when the order actually has more than one
      // distinct item title. Single-item orders need no picker at all.
      const attention = !!it.needsAttention;
      const itemChecks =
        it.titles.length > 1
          ? `<details class="item-picker${attention ? " needs-attention" : ""}">
               <summary class="item-picker-head">
                 ${
                   attention
                     ? `<span class="item-picker-attn" title="This order has multiple items — confirm which ones this charge covers">${attentionIconSvg()}</span>`
                     : ""
                 }
                 <span class="item-picker-label">Items in this charge</span>
                 <span class="item-picker-count">${escapeHtml(itemPickerSummaryLabel(it.selectedTitles.length, it.titles.length))}</span>
                 ${
                   attention
                     ? `<span class="item-picker-attn-label">${escapeHtml(itemAttentionLabel(it))}</span>`
                     : ""
                 }
               </summary>
               <div class="item-picker-panel">
                 <div class="item-picker-hint">${escapeHtml(itemPickerHint(it))}</div>
                 ${(it.items && it.items.length ? it.items : it.titles.map((t) => ({ title: t, price: null })))
                   .map((entry, ti) => {
                     const t = entry.title;
                     const price = entry.price;
                     return `<label class="item-opt">
                       <input type="checkbox" class="itemChk" value="${ti}"${selectedSet.has(t) ? " checked" : ""}${disabled}>
                       <span class="item-title" title="${escapeHtml(t)}">${escapeHtml(
                         t.length > 120 ? t.slice(0, 120) + "…" : t
                       )}</span>
                       <span class="item-price${price ? "" : " missing"}" title="${escapeHtml(price || "Price not available")}">${escapeHtml(price || "—")}</span>
                     </label>`;
                   })
                   .join("")}
                 ${
                   attention && !it.executed
                     ? `<div class="item-picker-actions"><button type="button" class="item-confirm-btn">Confirm selection</button></div>`
                     : ""
                 }
               </div>
             </details>`
          : "";
      const np = notePartsForTitles(it.orderId, it.selectedTitles);
      const statusPill = it.executed
        ? `<span class="pill ${it.writeResult && it.writeResult.verified === false ? "bad" : "ok"}">${
            it.writeResult && it.writeResult.ok === false ? "Failed" : "Updated ✓"
          }</span>`
        : "";
      return `<div class="card ${itemStatusClass(it)}" data-i="${i}">
        <div class="card-top">
          ${it.executed ? "" : `<input type="checkbox" class="approveChk"${checked ? " checked" : ""}>`}
          <span class="date">${escapeHtml(shortDate(it.date))}</span>
          <span class="amt ${it.isRefund ? "refund" : ""}">${dollars(it.amountCents)}${it.isRefund ? " refund" : ""}</span>
          ${statusPill}
          <span class="spacer"></span>
          <span class="conf" title="Match confidence">${it.confidence != null ? Math.round(it.confidence * 100) + "%" : ""}</span>
        </div>
        <div class="card-fields">
          <label class="field">
            <span>Name</span>
            <input type="text" class="descInput" value="${escapeHtml(it.merchant)}"${disabled}>
          </label>
          <label class="field budget-sm">
            <span>Budget</span>
            <select class="allocSel"${disabled}>${budgetOptionsHtml(it.allocation ? it.allocation.budgetItemId : "")}</select>
          </label>
        </div>
        ${itemChecks}
        <div class="note-line">
          <a href="${escapeHtml(np.url || "#")}" target="_blank" rel="noreferrer" title="${escapeHtml(np.url || "")}">${escapeHtml(np.snippet || "Open order")} ↗</a>
        </div>
      </div>`;
    });
    listEl.innerHTML = rows.join("");
    listEl.scrollTop = prevScroll;
    listEl.querySelectorAll(".card").forEach((card) => {
      if (openDetails.has(card.dataset.i)) {
        const details = card.querySelector("details.item-picker");
        if (details) details.open = true;
      }
    });
    if (focusState) {
      const card = listEl.querySelector(`.card[data-i="${focusState.i}"]`);
      if (card) {
        const sel =
          focusState.cls === "itemChk"
            ? `.itemChk[value="${focusState.value}"]`
            : `.${focusState.cls}`;
        const el = card.querySelector(sel);
        if (el) {
          el.focus({ preventScroll: true });
          if (typeof el.setSelectionRange === "function" && focusState.selStart != null) {
            try {
              el.setSelectionRange(focusState.selStart, focusState.selEnd);
            } catch {}
          }
        }
      }
    }
  }

  // Other (not auto-applied) outcomes.
  const otherBits = [];
  if (out.counts) {
    if (out.counts.needsReview) otherBits.push(`${out.counts.needsReview} need review`);
    if (out.counts.unmatched) otherBits.push(`${out.counts.unmatched} unmatched`);
    if (out.counts.noItemTitle) otherBits.push(`${out.counts.noItemTitle} no title`);
    if (out.counts.skippedAlreadyMatched) otherBits.push(`${out.counts.skippedAlreadyMatched} already labeled`);
    if (out.counts.skippedAllocated) otherBits.push(`${out.counts.skippedAllocated} already categorized`);
  }
  $("otherResults").textContent = otherBits.length ? "Skipped: " + otherBits.join(" · ") : "";
  updateApplyControls();
}

function updateApplyControls() {
  const pending = reviewItems.filter((it) => !it.executed && it.approved);
  const btn = $("applyBtn");
  btn.textContent = pending.length ? `Apply ${pending.length} change${pending.length === 1 ? "" : "s"}` : "Apply";
  const writing = lastWriteStatus && lastWriteStatus.running;
  btn.disabled = !pending.length || !!writing || busyPolling;
  $("selectAll").disabled = !reviewItems.some((it) => !it.executed);
  $("selectNone").disabled = !reviewItems.some((it) => !it.executed);
}

// Review list event delegation.
$("reviewList").addEventListener("change", async (e) => {
  const card = e.target.closest(".card");
  if (!card) return;
  const it = reviewItems[Number(card.dataset.i)];
  if (!it) return;
  if (e.target.classList.contains("approveChk")) {
    it.approved = !!e.target.checked;
    saveDraft(it.txnId, { approved: it.approved });
    updateApplyControls();
  } else if (e.target.classList.contains("itemChk")) {
    // Gather checked indices in the order the items appear on the order.
    let checked = Array.from(card.querySelectorAll(".itemChk:checked"))
      .map((el) => Number(el.value))
      .filter((n) => Number.isInteger(n) && n >= 0 && n < it.titles.length);
    if (!checked.length) {
      // Keep at least one item selected so the charge always has a label.
      e.target.checked = true;
      return;
    }
    it.selectedTitles = it.titles.filter((_, idx) => checked.includes(idx));
    it.selectionSource = "saved";
    it.needsAttention = false;
    it.suggestion = null;
    txnItemChoices[it.txnId] = it.selectedTitles.slice();
    await storageSet({ [TXN_ITEM_CHOICE_KEY]: txnItemChoices });
    recomputeItem(it);
    saveDraft(it.txnId, { merchant: it.merchant });
    renderReview();
  } else if (e.target.classList.contains("allocSel")) {
    const id = e.target.value;
    if (!id) {
      it.allocation = null;
    } else {
      it.allocation = {
        budgetId: lastBudget.budgetId || null,
        budgetItemId: id,
        label: budgetLabelFor(id),
      };
    }
    saveDraft(it.txnId, { allocation: it.allocation });
  } else if (e.target.classList.contains("descInput")) {
    it.merchant = e.target.value;
    saveDraft(it.txnId, { merchant: it.merchant });
  }
});

$("reviewList").addEventListener("click", async (e) => {
  const btn = e.target.closest(".item-confirm-btn");
  if (!btn) return;
  const card = btn.closest(".card");
  if (!card) return;
  const it = reviewItems[Number(card.dataset.i)];
  if (!it || !it.selectedTitles.length) return;
  it.selectionSource = "saved";
  it.needsAttention = false;
  it.suggestion = null;
  txnItemChoices[it.txnId] = it.selectedTitles.slice();
  await storageSet({ [TXN_ITEM_CHOICE_KEY]: txnItemChoices });
  recomputeItem(it);
  saveDraft(it.txnId, { merchant: it.merchant });
  renderReview();
});

$("reviewList").addEventListener("input", (e) => {
  if (!e.target.classList.contains("descInput")) return;
  const card = e.target.closest(".card");
  if (!card) return;
  const it = reviewItems[Number(card.dataset.i)];
  if (!it) return;
  it.merchant = e.target.value;
  saveDraft(it.txnId, { merchant: it.merchant }, { debounce: true });
});

$("selectAll").addEventListener("click", () => {
  reviewItems.forEach((it) => {
    if (!it.executed) {
      it.approved = true;
      reviewDrafts[it.txnId] = { ...(reviewDrafts[it.txnId] || {}), approved: true };
    }
  });
  storageSet({ [REVIEW_DRAFTS_KEY]: reviewDrafts });
  renderReview();
});
$("selectNone").addEventListener("click", () => {
  reviewItems.forEach((it) => {
    if (!it.executed) {
      it.approved = false;
      reviewDrafts[it.txnId] = { ...(reviewDrafts[it.txnId] || {}), approved: false };
    }
  });
  storageSet({ [REVIEW_DRAFTS_KEY]: reviewDrafts });
  renderReview();
});

// ---------- cross-view sync (popup <-> expanded full tab) ----------

function sameJson(a, b) {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function applyScanStatusUi(st) {
  lastStatus = st || null;
  if (!st) return;
  const btn = $("mainBtn");
  if (st.running) {
    btn.disabled = true;
    btn.textContent = "Searching…";
    showScanProgress(st);
    $("reviewSection").classList.add("hidden");
    return;
  }
  if (!scanRunningLocal && !(lastWriteStatus && lastWriteStatus.running)) {
    btn.disabled = false;
    btn.textContent = "Find Amazon charges";
  }
  if (st.ok === true && lastResult) {
    showScanSummary(lastResult, st);
  } else if (st.error) {
    showScanProgress({ error: st.error });
    if (lastResult) renderReview();
  }
}

function onStorageChanged(changes, area) {
  if (area && area !== "local") return;
  let rebuildReview = false;

  if (changes[REVIEW_DRAFTS_KEY]) {
    const next = changes[REVIEW_DRAFTS_KEY].newValue || {};
    // Keep not-yet-flushed local name edits from being overwritten by remote sync.
    const merged = { ...next };
    for (const id of dirtyDraftTxns) {
      if (reviewDrafts[id]) merged[id] = { ...(merged[id] || {}), ...reviewDrafts[id] };
    }
    if (!sameJson(merged, reviewDrafts)) {
      reviewDrafts = merged;
      rebuildReview = true;
    }
  }
  if (changes[TXN_ITEM_CHOICE_KEY]) {
    const next = changes[TXN_ITEM_CHOICE_KEY].newValue || {};
    if (!sameJson(next, txnItemChoices)) {
      txnItemChoices = next;
      rebuildReview = true;
    }
  }
  if (changes[ORDER_TITLE_CHOICE_KEY]) {
    const next = changes[ORDER_TITLE_CHOICE_KEY].newValue || {};
    if (!sameJson(next, titleChoices)) {
      titleChoices = next;
      rebuildReview = true;
    }
  }
  if (changes[THEME_KEY]) {
    applyTheme(changes[THEME_KEY].newValue || "system");
  }
  if (changes[STAGE_KEYS.log]) {
    const next = changes[STAGE_KEYS.log].newValue || [];
    if (!sameJson(next, lastLog)) {
      lastLog = next;
      showLog(lastLog);
    }
  }
  if (changes[STAGE_KEYS.status]) {
    const next = changes[STAGE_KEYS.status].newValue || null;
    if (!sameJson(next, lastStatus)) applyScanStatusUi(next);
  }
  if (changes[STAGE_KEYS.result]) {
    const next = changes[STAGE_KEYS.result].newValue || null;
    if (!sameJson(next, lastResult)) {
      lastResult = next;
      rebuildReview = true;
    }
  }
  if (changes[WRITE_STATUS_KEY]) {
    const next = changes[WRITE_STATUS_KEY].newValue || null;
    if (!sameJson(next, lastWriteStatus)) {
      lastWriteStatus = next;
      renderApplyStatus(lastWriteStatus);
      updateApplyControls();
      updateRevertSection();
    }
  }
  if (changes[ED_WRITE_AUDIT_KEY]) {
    const next = changes[ED_WRITE_AUDIT_KEY].newValue || [];
    if (!sameJson(next, lastAudit)) {
      lastAudit = next;
      updateRevertSection();
    }
  }
  if (changes["amazonOrders"]) {
    ordersCache = changes["amazonOrders"].newValue || {};
  }

  if (rebuildReview) {
    if (lastResult) buildReviewItems(lastResult);
    renderReview();
  }
}

// Pull full state on window focus / tab visibility in case an update was
// missed while a view was backgrounded (popup closes when it loses focus, but
// the full-page tab can sit in the background).
async function refreshFromStorageOnFocus() {
  const got = await storageGet([
    STAGE_KEYS.status,
    STAGE_KEYS.result,
    STAGE_KEYS.log,
    WRITE_STATUS_KEY,
    ED_WRITE_AUDIT_KEY,
    ORDER_TITLE_CHOICE_KEY,
    TXN_ITEM_CHOICE_KEY,
    REVIEW_DRAFTS_KEY,
    THEME_KEY,
    "amazonOrders",
  ]);
  let rebuildReview = false;
  const theme = got[THEME_KEY];
  if (theme) applyTheme(theme);
  const nextDrafts = got[REVIEW_DRAFTS_KEY] || {};
  const mergedDrafts = { ...nextDrafts };
  for (const id of dirtyDraftTxns) {
    if (reviewDrafts[id]) mergedDrafts[id] = { ...(mergedDrafts[id] || {}), ...reviewDrafts[id] };
  }
  if (!sameJson(mergedDrafts, reviewDrafts)) {
    reviewDrafts = mergedDrafts;
    rebuildReview = true;
  }
  const nextTxnChoices = got[TXN_ITEM_CHOICE_KEY] || {};
  if (!sameJson(nextTxnChoices, txnItemChoices)) {
    txnItemChoices = nextTxnChoices;
    rebuildReview = true;
  }
  const nextOrderChoices = got[ORDER_TITLE_CHOICE_KEY] || {};
  if (!sameJson(nextOrderChoices, titleChoices)) {
    titleChoices = nextOrderChoices;
    rebuildReview = true;
  }
  const nextResult = got[STAGE_KEYS.result] || null;
  if (!sameJson(nextResult, lastResult)) {
    lastResult = nextResult;
    rebuildReview = true;
  }
  const nextAudit = got[ED_WRITE_AUDIT_KEY] || [];
  if (!sameJson(nextAudit, lastAudit)) {
    lastAudit = nextAudit;
    updateRevertSection();
  }
  const nextWrite = got[WRITE_STATUS_KEY] || null;
  if (!sameJson(nextWrite, lastWriteStatus)) {
    lastWriteStatus = nextWrite;
    renderApplyStatus(lastWriteStatus);
    updateApplyControls();
  }
  const nextStatus = got[STAGE_KEYS.status] || null;
  if (!sameJson(nextStatus, lastStatus)) applyScanStatusUi(nextStatus);
  if (got["amazonOrders"]) ordersCache = got["amazonOrders"] || {};
  if (rebuildReview) {
    if (lastResult) buildReviewItems(lastResult);
    renderReview();
  }
  updateApplyControls();
  updateRevertSection();
}

// ---------- scan pipeline ----------

async function pollScanUntilDone() {
  let st = null;
  let log = [];
  const startedAt = Date.now();
  while (true) {
    await sleepMs(800);
    let poll = null;
    try {
      poll = await chrome.runtime.sendMessage({ type: "autoStageStatus" });
    } catch {}
    if (poll && poll.ok) {
      st = poll.status || st;
      log = poll.log || log;
    } else {
      const got = await storageGet([STAGE_KEYS.status, STAGE_KEYS.log]);
      st = got[STAGE_KEYS.status] || st;
      log = got[STAGE_KEYS.log] || log;
    }
    showLog(log);
    if (st) showScanProgress(st);
    if (st && st.running === false) break;
    if (Date.now() - startedAt > 10 * 60 * 1000) break;
  }
  const got = await storageGet([STAGE_KEYS.status, STAGE_KEYS.result, STAGE_KEYS.log]);
  return {
    status: got[STAGE_KEYS.status] || st,
    result: got[STAGE_KEYS.result] || null,
    log: got[STAGE_KEYS.log] || log,
  };
}

async function runScan() {
  const btn = $("mainBtn");
  if (btn.disabled || scanRunningLocal) return;
  scanRunningLocal = true;
  btn.disabled = true;
  btn.textContent = "Searching…";
  $("reviewSection").classList.add("hidden");
  $("reviewSummary").textContent = "";
  $("reviewList").innerHTML = "";
  const range = defaultRange();
  const minDate = ($("amazonSince") && $("amazonSince").value) || null;
  showScanProgress({ running: true, step: 0, totalSteps: 4, message: "Starting… (required pages open automatically)" });

  let startRes = null;
  try {
    startRes = await chrome.runtime.sendMessage({
      type: "runAutoStage",
      startDate: range.startDate,
      endDate: range.endDate,
      minDate,
    });
  } catch (e) {
    scanRunningLocal = false;
    showScanProgress({ error: String(e) });
    btn.disabled = false;
    btn.textContent = "Find Amazon charges";
    return;
  }
  if (!startRes || !startRes.ok) {
    scanRunningLocal = false;
    showScanProgress({ error: (startRes && startRes.error) || "Could not start the scan." });
    btn.disabled = false;
    btn.textContent = "Find Amazon charges";
    return;
  }

  const { status: st, result } = await pollScanUntilDone();
  if (st && st.running) {
    showScanProgress({ error: "Timed out waiting for the scan." });
  } else if (!st || st.ok !== true || !result) {
    showScanProgress({ error: (st && st.error) || "Scan stopped without a result — see the log in Advanced." });
  } else {
    lastResult = result;
    buildReviewItems(result);
    renderReview();
    showScanSummary(result, st);
  }
  scanRunningLocal = false;
  btn.disabled = false;
  btn.textContent = "Find Amazon charges";
  updateApplyControls();
}

$("mainBtn").addEventListener("click", runScan);

// ---------- write pipeline (apply / revert) ----------

async function pollWriteUntilDone() {
  const startedAt = Date.now();
  let st = null;
  while (true) {
    await sleepMs(800);
    let poll = null;
    try {
      poll = await chrome.runtime.sendMessage({ type: "m2WriteStatus" });
    } catch {}
    if (poll && poll.ok) {
      st = poll.status || st;
      lastAudit = poll.audit || lastAudit;
      showLog(poll.log || lastLog);
    } else {
      const got = await storageGet([WRITE_STATUS_KEY, ED_WRITE_AUDIT_KEY, STAGE_KEYS.log]);
      st = got[WRITE_STATUS_KEY] || st;
      lastAudit = got[ED_WRITE_AUDIT_KEY] || lastAudit;
      showLog(got[STAGE_KEYS.log] || lastLog);
    }
    if (st) {
      lastWriteStatus = st;
      renderApplyStatus(st);
    }
    if (st && st.running === false) break;
    if (Date.now() - startedAt > 15 * 60 * 1000) break;
  }
  return st;
}

function renderApplyStatus(st) {
  const el = $("applyStatus");
  if (!el) return;
  if (!st) {
    el.classList.add("hidden");
    return;
  }
  el.classList.remove("hidden");
  const kind = st.kind === "revert" ? "revert" : "apply";
  const total = Number(st.total) || 0;
  const done = Number(st.done) || 0;
  const failed = Number(st.failed) || 0;
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 100;
  const heading =
    st.running
      ? st.message || (kind === "revert" ? "Reverting…" : "Applying…")
      : st.ok === false
      ? kind === "revert"
        ? "Revert finished with errors"
        : "Finished with errors"
      : headingForDone(st);
  const bits = [];
  if (st.backupFilename) bits.push(`Backup saved: <code>${escapeHtml(st.backupFilename)}</code>`);
  if (st.verification && st.verification.probeOk) {
    if (kind === "revert") {
      bits.push(
        st.verification.allOk
          ? `<span class="ok">Verified in EveryDollar</span>`
          : `<span class="warn">Check EveryDollar — restored values look different</span>`
      );
    } else {
      const verified = (st.results || []).filter((r) => r && r.verified === true).length;
      const okCount = (st.results || []).filter((r) => r && r.ok).length;
      bits.push(
        st.verification.allOk
          ? `<span class="ok">Verified in EveryDollar (${verified} of ${okCount})</span>`
          : `<span class="warn">Some changes look different in EveryDollar (${verified} of ${okCount} matched)</span>`
      );
    }
  }
  const itemsHtml = (st.results || [])
    .map((r) => {
      const label = `${r.date || ""} · ${r.merchant || r.txnId}`;
      const failVerb = kind === "revert" ? "Couldn't restore" : "Couldn't update";
      const state = r.ok
        ? `<span class="ok">${kind === "revert" ? "Restored" : "Updated"}${
            r.verified === true ? " ✓" : r.verified === false ? " ⚠ check in EveryDollar" : ""
          }</span>`
        : `<span class="bad">${failVerb}${
            r.error ? " — " + escapeHtml(String(r.error).replace(/\s*\(HTTP \d+\)/gi, "").slice(0, 160)) : ""
          }</span>`;
      return `<div class="write-item">${escapeHtml(label)} — ${state}</div>`;
    })
    .join("");

  const progressLine = st.running
    ? `Updating ${done} of ${total}…`
    : failed
    ? `${done} of ${total} ${kind === "revert" ? "restored" : "updated"} · ${failed} couldn't be ${
        kind === "revert" ? "restored" : "updated"
      }`
    : kind === "revert"
    ? `All ${total} restored`
    : `All ${total} updated`;
  const footerHint = st.running
    ? ""
    : st.edRefreshed
    ? `<div class="hint">EveryDollar was refreshed automatically.</div>`
    : `<div class="hint">Refresh EveryDollar to see the ${
        kind === "revert" ? "restored" : "updated"
      } list.</div>`;

  el.innerHTML =
    `<div><b>${escapeHtml(heading)}</b></div>` +
    `<div class="progress-outer"><div class="progress-inner" style="width:${pct}%;background:${
      st.running ? "var(--progress-fill)" : st.ok === false ? "var(--red)" : "var(--green)"
    };animation:${st.running ? "" : "none"}"></div></div>` +
    `<div class="muted">${escapeHtml(progressLine)}</div>` +
    (bits.length ? `<div class="hint">${bits.join(" · ")}</div>` : "") +
    (itemsHtml ? `<div class="write-list">${itemsHtml}</div>` : "") +
    footerHint;
}

function headingForDone(st) {
  if (st.kind === "revert") {
    const okN = (st.results || []).filter((r) => r && r.ok).length;
    return `Reverted ${okN} transaction${okN === 1 ? "" : "s"}.`;
  }
  const okN = (st.results || []).filter((r) => r && r.ok).length;
  return `Applied ${okN} change${okN === 1 ? "" : "s"}.`;
}

function applyRange() {
  const out = (lastResult && lastResult.out) || {};
  const r = out.inputs && out.inputs.everyDollarProbe && out.inputs.everyDollarProbe.range;
  if (r && r.startDate && r.endDate) return r;
  return defaultRange();
}

async function refreshAfterWrite() {
  const got = await storageGet([STAGE_KEYS.result, ED_WRITE_AUDIT_KEY, WRITE_STATUS_KEY]);
  lastAudit = got[ED_WRITE_AUDIT_KEY] || lastAudit;
  if (got[STAGE_KEYS.result]) {
    lastResult = got[STAGE_KEYS.result];
    buildReviewItems(lastResult);
    renderReview();
  }
  lastWriteStatus = got[WRITE_STATUS_KEY] || lastWriteStatus;
  if (lastWriteStatus && !lastWriteStatus.running) renderApplyStatus(lastWriteStatus);
  updateApplyControls();
  updateRevertSection();
}

$("applyBtn").addEventListener("click", async () => {
  const chosen = reviewItems.filter((it) => !it.executed && it.approved);
  if (!chosen.length) return;
  const btn = $("applyBtn");
  btn.disabled = true;
  btn.textContent = "Applying…";
  const range = applyRange();
  const items = chosen.map((it) => {
    const trimmed = String(it.merchant || "").trim();
    return {
      txnId: it.txnId,
      date: it.date,
      amountCents: it.amountCents,
      orderId: it.orderId,
      merchant: trimmed.startsWith("Amazon - ") ? trimmed : `Amazon - ${trimmed || "Amazon"}`,
      note: it.note || null,
      allocation: it.allocation
        ? {
            budgetId: it.allocation.budgetId || (lastBudget && lastBudget.budgetId) || null,
            budgetItemId: it.allocation.budgetItemId,
            label: it.allocation.label || null,
          }
        : null,
    };
  });
  busyPolling = true;
  renderApplyStatus({
    running: true,
    kind: "apply",
    total: items.length,
    done: 0,
    failed: 0,
    results: [],
    message: "Starting… saving a CSV backup first.",
  });

  let startRes = null;
  try {
    startRes = await chrome.runtime.sendMessage({
      type: "m2Apply",
      items,
      startDate: range.startDate,
      endDate: range.endDate,
    });
  } catch (e) {
    startRes = { ok: false, error: String(e) };
  }
  if (!startRes || !startRes.ok) {
    busyPolling = false;
    renderApplyStatus({ running: false, ok: false, kind: "apply", total: items.length, done: 0, failed: items.length, results: [], error: (startRes && startRes.error) || "Could not start", message: (startRes && startRes.error) || "Could not start" });
    updateApplyControls();
    return;
  }
  const st = await pollWriteUntilDone();
  busyPolling = false;
  await refreshAfterWrite();
  if (st && st.running) {
    renderApplyStatus({ ...st, running: false, ok: false, error: "Timed out waiting for the write batch.", message: "Timed out waiting for the write batch." });
  }
});

$("revertBtn").addEventListener("click", async () => {
  const pending = lastAudit.filter((a) => a && a.kind === "apply" && a.ok && !a.reverted);
  if (!pending.length) return;
  const batchId = pending[pending.length - 1].batchId;
  const count = pending.filter((a) => a.batchId === batchId).length;
  const btn = $("revertBtn");
  btn.disabled = true;
  btn.textContent = "Reverting…";
  const range = applyRange();
  busyPolling = true;
  renderApplyStatus({
    running: true,
    kind: "revert",
    total: count,
    done: 0,
    failed: 0,
    results: [],
    message: "Starting revert…",
  });
  let startRes = null;
  try {
    startRes = await chrome.runtime.sendMessage({
      type: "m2Revert",
      batchId,
      startDate: range.startDate,
      endDate: range.endDate,
    });
  } catch (e) {
    startRes = { ok: false, error: String(e) };
  }
  if (!startRes || !startRes.ok) {
    busyPolling = false;
    renderApplyStatus({ running: false, ok: false, kind: "revert", total: count, done: 0, failed: count, results: [], error: (startRes && startRes.error) || "Could not start revert", message: (startRes && startRes.error) || "Could not start revert" });
    updateRevertSection();
    return;
  }
  const st = await pollWriteUntilDone();
  busyPolling = false;
  await refreshAfterWrite();
  if (st && st.running) {
    renderApplyStatus({ ...st, running: false, ok: false, error: "Timed out waiting for the revert.", message: "Timed out waiting for the revert." });
  }
});

function updateRevertSection() {
  const pending = lastAudit.filter((a) => a && a.kind === "apply" && a.ok && !a.reverted);
  const section = $("revertSection");
  if (!pending.length) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");
  const batchId = pending[pending.length - 1].batchId;
  const batchEntries = pending.filter((a) => a.batchId === batchId);
  const btn = $("revertBtn");
  btn.textContent = `Revert last applied batch (${batchEntries.length} transaction${batchEntries.length === 1 ? "" : "s"})`;
  const writing = lastWriteStatus && lastWriteStatus.running;
  btn.disabled = !!writing || busyPolling;
  $("revertStatus").textContent =
    `Last applied ${(batchEntries[0].ts || "").replace("T", " ").slice(0, 16)} · restores original names, notes and categories.`;
}

// ---------- downloads / log ----------

$("downloadPreview").addEventListener("click", () => {
  if (!lastResult || !lastResult.out) return;
  const blob = new Blob([JSON.stringify(lastResult.out, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `amazon-everydollar-preview-${timestamp()}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

function csvCell(v) {
  const s = v == null ? "" : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

$("downloadBackup").addEventListener("click", async () => {
  const got = await storageGet(["edBackups"]);
  const backups = Array.isArray(got.edBackups) ? got.edBackups : [];
  const latest = backups.length ? backups[backups.length - 1] : null;
  if (!latest || !latest.csv) return;
  const blob = new Blob([latest.csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = latest.filename || `ed-backup-${timestamp()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});

$("copyLog").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(formatStageLog(lastLog) || "No log yet.");
    $("copyLog").textContent = "Copied ✓";
    setTimeout(() => ($("copyLog").textContent = "Copy log"), 1200);
  } catch {}
});

// ---------- restore on open ----------

$("openFull").addEventListener("click", () => {
  try {
    chrome.tabs.create({ url: chrome.runtime.getURL("src/popup.html?full=1") });
  } catch {}
});

async function init() {
  try {
    if (new URLSearchParams(location.search).get("full") === "1") document.body.classList.add("full");
  } catch {}
  try {
    chrome.storage.onChanged.addListener(onStorageChanged);
  } catch {}
  window.addEventListener("focus", () => {
    refreshFromStorageOnFocus();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshFromStorageOnFocus();
  });
  try {
    await chrome.runtime.sendMessage({ type: "clearBadge" });
  } catch {}
  const got = await storageGet([
    STAGE_KEYS.status,
    STAGE_KEYS.result,
    STAGE_KEYS.log,
    WRITE_STATUS_KEY,
    ED_WRITE_AUDIT_KEY,
    ORDER_TITLE_CHOICE_KEY,
    TXN_ITEM_CHOICE_KEY,
    REVIEW_DRAFTS_KEY,
    THEME_KEY,
  ]);
  applyTheme(got[THEME_KEY] || "system");
  titleChoices = got[ORDER_TITLE_CHOICE_KEY] || {};
  txnItemChoices = got[TXN_ITEM_CHOICE_KEY] || {};
  reviewDrafts = got[REVIEW_DRAFTS_KEY] || {};
  lastAudit = got[ED_WRITE_AUDIT_KEY] || [];
  lastLog = got[STAGE_KEYS.log] || [];
  showLog(lastLog);
  lastResult = got[STAGE_KEYS.result] || null;
  const st = got[STAGE_KEYS.status] || null;
  lastStatus = st;
  const wst = got[WRITE_STATUS_KEY] || null;

  try {
    const gotOrders = await storageGet(["amazonOrders"]);
    ordersCache = gotOrders.amazonOrders || {};
  } catch {}

  if (lastResult) {
    buildReviewItems(lastResult);
    renderReview();
  }
  if (st && st.running) {
    $("mainBtn").disabled = true;
    $("mainBtn").textContent = "Searching…";
    showScanProgress(st);
    const { status: finalSt, result } = await pollScanUntilDone();
    $("mainBtn").disabled = false;
    $("mainBtn").textContent = "Find Amazon charges";
    if (finalSt && finalSt.ok === true && result) {
      lastResult = result;
      buildReviewItems(result);
      renderReview();
      showScanSummary(result, finalSt);
    } else if (finalSt && finalSt.error) {
      showScanProgress({ error: finalSt.error });
    }
  } else if (lastResult && st && st.ok === true) {
    showScanSummary(lastResult, st);
  } else if (st && st.ok === false && st.error) {
    showScanProgress({ error: "Last run failed: " + st.error });
  }

  if (wst && wst.running) {
    busyPolling = true;
    lastWriteStatus = wst;
    renderApplyStatus(wst);
    const finalSt = await pollWriteUntilDone();
    busyPolling = false;
    if (finalSt && finalSt.running) {
      renderApplyStatus({ ...finalSt, running: false, ok: false, error: "Timed out waiting.", message: "Timed out." });
    }
    await refreshAfterWrite();
  } else if (wst && wst.finishedAt) {
    lastWriteStatus = wst;
    renderApplyStatus(wst);
  }
  updateApplyControls();
  updateRevertSection();
}

init();
