// Offline simulation harness for the M2 apply/revert pipelines and the
// pageUpdateTransaction write primitive (vm + stubbed chrome/fetch).
// Run: node tests/m2-sim.js

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = path.join(__dirname, "..", "extension", "src");
const matcherSrc = fs.readFileSync(path.join(SRC, "matcher.js"), "utf8");
const pipelineSrc = fs.readFileSync(path.join(SRC, "stage-pipeline.js"), "utf8");
const bgSrc = fs.readFileSync(path.join(SRC, "background.js"), "utf8");

// ---------- 1) pageUpdateTransaction with allocation ----------
async function testPageUpdateTransaction() {
  const start = bgSrc.indexOf("async function pageUpdateTransaction");
  const end = bgSrc.indexOf("// Injected into the EveryDollar tab while M2 writes run");
  assert(start > 0 && end > start, "could not locate pageUpdateTransaction");
  const fnSrc = bgSrc.slice(start, end);

  const calls = [];
  let stored = {
    id: "t1",
    date: "2026-12-10",
    amount: -1839,
    merchant: "Amazon",
    note: null,
    allocations: [],
  };
  const ctx = {
    window: { _CSRF: "csrf-xyz" },
    document: { querySelector: () => null },
    fetch: async (path, opts) => {
      const method = (opts && opts.method) || "GET";
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.push({ method, path, body, headers: opts && opts.headers });
      if (method === "GET") {
        return { status: 200, ok: true, headers: { get: () => "application/json" }, text: async () => JSON.stringify(stored) };
      }
      if (method === "PUT") {
        stored = { ...stored, ...body };
        return { status: 200, ok: true, headers: { get: () => "application/json" }, text: async () => JSON.stringify(stored) };
      }
      throw new Error("unexpected method " + method);
    },
  };
  vm.createContext(ctx);
  vm.runInContext(fnSrc + "\nglobalThis.__pageUpdateTransaction = pageUpdateTransaction;", ctx);

  const out = await ctx.__pageUpdateTransaction({
    txnId: "t1",
    merchant: "Amazon - Puzzle",
    note: "SYNARRY...\nhttps://www.amazon.com/gp/your-account/order-details?orderID=111-1",
    allocation: { budgetId: "budget-1", budgetItemId: "item-9", label: "Gifts" },
    rawTransaction: null,
  });
  assert.strictEqual(out.success, true);
  assert.strictEqual(out.putStatus, 200);
  assert.strictEqual(out.allocationMode, "assign-one");
  const putBody = calls.find((c) => c.method === "PUT").body;
  assert.strictEqual(putBody.allocations.length, 1);
  assert.strictEqual(putBody.allocations[0].budgetItemId, "item-9");
  assert.strictEqual(putBody.allocations[0].amount, -1839);
  assert.strictEqual(putBody.allocations[0].whole, true);
  assert.strictEqual(calls.find((c) => c.method === "PUT").headers["x-csrf-token"], "csrf-xyz");
  assert.strictEqual((putBody.note || "").includes("\n"), true);

  // Revert: restore allocations to [] and note to null
  calls.length = 0;
  const rev = await ctx.__pageUpdateTransaction({
    txnId: "t1",
    merchant: "Amazon",
    note: null,
    setAllocations: [],
    rawTransaction: null,
  });
  assert.strictEqual(rev.success, true);
  const revBody = calls.find((c) => c.method === "PUT").body;
  assert.deepStrictEqual(revBody.allocations, []);
  assert.strictEqual(revBody.note, null);
  assert.strictEqual(revBody.merchant, "Amazon");
  console.log("ok  pageUpdateTransaction: allocation assign + revert restore");
}

// ---------- 2) apply + revert pipelines ----------
function makeEnv() {
  const store = {};
  const downloads = [];
  const log = [];
  const overlayStates = [];
  const tabs = { active: null, reloads: [] };
  const edTxns = [
    { id: "t1", date: "2026-12-10", merchant: "Amazon", amount: -1839, note: null, allocations: [], deletedAt: null },
    { id: "t2", date: "2026-12-11", merchant: "Amazon", amount: -4325, note: null, allocations: [], deletedAt: null },
  ];
  const edProbe = {
    href: "https://www.everydollar.com/app/budget",
    csrfPresent: true,
    transactions: { status: 200, ok: true, body: { startDate: "2026-12-01", endDate: "2026-12-16", transactions: edTxns } },
    budget: { status: 200, ok: true, body: { id: "budget-1", date: "2026-12-01", groups: [{ label: "Gifts", budgetItems: [{ id: "item-9", label: "Gifts", type: "expense" }] }] } },
    budgets: { status: 200, ok: true, body: {} },
    errors: [],
  };
  let writeFailFor = null; // txnId to fail on apply

  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    EDMatcher: null,
    pageShowOverlay: function pageShowOverlay() {},
    pageUpdateTransaction: function pageUpdateTransaction() {},
    chrome: {
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) if (k in store) out[k] = store[k];
            return out;
          },
          set: async (obj) => Object.assign(store, obj),
        },
      },
      runtime: { getPlatformInfo: (cb) => { cb && cb({}); }, lastError: null },
      action: {
        setBadgeText: () => {},
        setBadgeBackgroundColor: () => {},
        setTitle: () => {},
      },
      downloads: {
        download: async (opts) => {
          downloads.push({ filename: opts.filename, url: opts.url });
          return downloads.length;
        },
      },
      tabs: {
        update: async (tabId, props) => {
          if (props.active) tabs.active = tabId;
          return { id: tabId };
        },
        reload: async (tabId, opts) => {
          tabs.reloads.push({ tabId, opts: opts || {} });
        },
        get: async (tabId) => ({ id: tabId, status: "complete" }),
      },
    },
    ensureEdBudgetTab: async () => ({ tab: { id: 7, url: "https://www.everydollar.com/app/budget" }, opened: false }),
    runEdProbe: async () => ({ ok: true, tabUrl: exEdUrl(), tabId: 7, openedTab: false, data: JSON.parse(JSON.stringify(edProbe)) }),
    runAmazonScan: async () => ({ ok: false, error: "not used" }),
    runAmazonEnrichOrders: async () => ({ ok: false, error: "not used" }),
    injectMain: async (tabId, func, args) => {
      const name = func && func.name;
      if (name === "pageShowOverlay") {
        overlayStates.push(args[0]);
        return true;
      }
      // Write primitive simulation.
      const payload = args[0];
      const t = edTxns.find((x) => x.id === payload.txnId);
      if (!t) return { success: false, errors: ["missing"], attempts: [] };
      const before = { id: t.id, date: t.date, amount: t.amount, merchant: t.merchant, note: t.note, allocations: JSON.parse(JSON.stringify(t.allocations)) };
      if (payload.merchant && payload.merchant !== "Amazon" && payload.txnId === writeFailFor && !payload.setAllocations) {
        return { success: false, putStatus: 422, errors: ["PUT 422"], before, attempts: [{ label: "x", status: 422, ok: false }] };
      }
      t.merchant = payload.merchant;
      t.note = payload.note;
      if (Array.isArray(payload.setAllocations)) t.allocations = payload.setAllocations;
      else if (payload.allocation && payload.allocation.budgetItemId) {
        t.allocations = [{ amount: t.amount, budgetId: payload.allocation.budgetId, budgetItemId: payload.allocation.budgetItemId, label: payload.allocation.label, transactionId: "urn:everydollar:budget:transaction:" + t.id, whole: true }];
      }
      return { success: true, putStatus: 200, before, allocationMode: payload.allocation ? "assign-one" : payload.setAllocations ? "set-revert" : null, attempts: [{ label: "put", status: 200, ok: true }], responsePreview: JSON.stringify(t).slice(0, 500) };
    },
    __test: { store, downloads, log, overlayStates, tabs, edTxns, edProbe, setWriteFail: (id) => (writeFailFor = id) },
  };
  function exEdUrl() {
    return "https://www.everydollar.com/app/budget";
  }
  vm.createContext(ctx);
  vm.runInContext(matcherSrc, ctx);
  vm.runInContext(pipelineSrc, ctx);
  return ctx;
}

async function testApplyRevert() {
  const ctx = makeEnv();
  // Seed a saved review preview, like the popup would have after a scan.
  ctx.__test.store.autoStageResult = {
    generatedAt: "2026-12-16T00:00:00.000Z",
    out: {
      mode: "dry-run",
      writesPerformed: 0,
      staged: [
        { txnId: "t1", executed: false, proposedDescription: "Amazon - Puzzle" },
        { txnId: "t2", executed: false, proposedDescription: "Amazon - Ring light" },
      ],
    },
  };
  ctx.__test.setWriteFail("t2"); // first apply fails on t2
  const res = await vm.runInContext(`runM2ApplyPipeline(__applyMsg)`, Object.assign(ctx, {
    __applyMsg: {
      startDate: "2026-12-01",
      endDate: "2026-12-16",
      items: [
        { txnId: "t1", date: "2026-12-10", amountCents: -1839, orderId: "O1", merchant: "Amazon - Puzzle", note: "SYNARRY...\nhttps://amazon.com/x", allocation: { budgetId: "budget-1", budgetItemId: "item-9", label: "Gifts" } },
        { txnId: "t2", date: "2026-12-11", amountCents: -4325, orderId: "O2", merchant: "Amazon - Ring light", note: "Philips...\nhttps://amazon.com/y", allocation: null },
      ],
    },
  }));
  assert.strictEqual(res.ok, false, "one item failed -> overall not ok");
  assert.strictEqual(res.done, 1);
  assert.strictEqual(res.failed, 1);
  const backups = ctx.__test.store.edBackups || [];
  assert.strictEqual(backups.length, 1, "local backup saved in storage");
  assert(backups[0].filename.startsWith("ed-backup-"), "backup filename");
  assert(backups[0].csv.includes("txnId,date,merchant"), "CSV header");
  assert.strictEqual(ctx.__test.downloads.length, 0, "no automatic file download");
  const t1 = ctx.__test.edTxns.find((x) => x.id === "t1");
  assert.strictEqual(t1.merchant, "Amazon - Puzzle");
  assert.strictEqual(t1.allocations.length, 1);
  assert.strictEqual(t1.allocations[0].budgetItemId, "item-9");
  const t2 = ctx.__test.edTxns.find((x) => x.id === "t2");
  assert.strictEqual(t2.merchant, "Amazon", "failed write should be unchanged");
  const ws = ctx.__test.store.m2WriteStatus;
  assert.strictEqual(ws.running, false);
  assert.strictEqual(ws.failed, 1);
  const r1 = ws.results[0];
  assert.strictEqual(r1.verified, true, "t1 verified by fresh read");
  const audit = ctx.__test.store.edWriteAudit;
  assert.strictEqual(audit.length, 2);
  assert.strictEqual(audit[0].ok, true);
  assert.strictEqual(audit[0].before.merchant, "Amazon");
  assert.strictEqual(audit[1].ok, false);
  assert.strictEqual(ctx.__test.tabs.active, null, "ED tab must stay unfocused while applying");
  assert.strictEqual(ctx.__test.tabs.reloads.length, 1, "ED tab force-refreshed after apply");
  assert.strictEqual(ctx.__test.tabs.reloads[0].tabId, 7);
  assert.strictEqual(ctx.__test.tabs.reloads[0].opts.bypassCache, true);
  // Apply marks only the successful item executed in the saved review result.
  const appliedStaged = ctx.__test.store.autoStageResult.out.staged;
  assert.strictEqual(appliedStaged.find((s) => s.txnId === "t1").executed, true);
  assert.strictEqual(appliedStaged.find((s) => s.txnId === "t2").executed, false);
  assert.strictEqual(ctx.__test.store.autoStageResult.out.mode, "applied");
  assert.strictEqual(ctx.__test.store.autoStageResult.out.writesPerformed, 1);

  // Revert the batch
  const rev = await vm.runInContext(`runM2RevertPipeline(__revMsg)`, Object.assign(ctx, {
    __revMsg: { startDate: "2026-12-01", endDate: "2026-12-16" },
  }));
  assert.strictEqual(rev.ok, true);
  assert.strictEqual(rev.done, 1);
  assert.strictEqual(ctx.__test.edTxns.find((x) => x.id === "t1").merchant, "Amazon");
  assert.strictEqual(ctx.__test.edTxns.find((x) => x.id === "t1").allocations.length, 0);
  assert.strictEqual(ctx.__test.edTxns.find((x) => x.id === "t1").note, null);
  assert.strictEqual(ctx.__test.store.edWriteAudit.find((a) => a.txnId === "t1").reverted, true);
  assert.strictEqual(ctx.__test.store.m2WriteStatus.kind, "revert");
  assert.strictEqual(ctx.__test.store.m2WriteStatus.ok, true);
  assert.strictEqual(ctx.__test.tabs.active, null, "ED tab stays unfocused during revert too");
  assert.strictEqual(ctx.__test.tabs.reloads.length, 2, "ED tab force-refreshed after revert");
  assert.strictEqual(ctx.__test.tabs.reloads[1].opts.bypassCache, true);
  // Revert clears the Updated marker so the card returns to its pre-apply state.
  const revertedStaged = ctx.__test.store.autoStageResult.out.staged;
  assert.strictEqual(revertedStaged.find((s) => s.txnId === "t1").executed, false, "reverted txn no longer executed");
  assert.strictEqual(revertedStaged.find((s) => s.txnId === "t1").writeResult, undefined, "reverted txn has no write result");
  assert.strictEqual(revertedStaged.find((s) => s.txnId === "t2").executed, false);
  assert.strictEqual(ctx.__test.store.autoStageResult.out.mode, "dry-run");
  assert.strictEqual(ctx.__test.store.autoStageResult.out.writesPerformed, 0);
  console.log("ok  apply pipeline: local backup, allocation write, failure isolation, verification, audit, revert restore");
}

(async () => {
  await testPageUpdateTransaction();
  await testApplyRevert();
  console.log("m2-sim passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
