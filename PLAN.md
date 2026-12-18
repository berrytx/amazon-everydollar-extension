# Amazon to EveryDollar Extension — Build Plan (v0, for review)

**Status:** draft for review · **Date:** 2026-12-16
**Owner:** project maintainer · **Builder:** Goose (with the maintainer testing in a real logged-in browser)
**Target machine:** PopOS/Ubuntu, Chromium-based browser (Brave/Chrome installed), Goose app, local Ollama (`qwen3.5:4b`)

---

## 1. What we're building

A **local, unpacked Chrome (MV3) extension** that runs in the user's own logged-in
browser tabs to:

1. Read unassigned `Amazon.com`-type transactions from EveryDollar (via its web app's
   internal API, from the everydollar.com tab).
2. Read Amazon charges + line items from Amazon pages the user has opened
   (order history / "Your Payments ▸ Transactions").
3. Match each EveryDollar charge to the Amazon order/charge it paid for (amount,
   date, grouping, consumption ledger).
4. Propose a **note** ("what it actually was") and a **budget line item allocation**
   per transaction, with a confidence score.
5. Let the user **review/approve** in a popup (v1 always approve-first), then write
   the note + allocation back to EveryDollar and log an audit entry with one-click revert.
6. Later: learn category rules from exported EveryDollar CSV history; optional local
   LLM classification for the long tail; optional daily over-budget/projection report.

### Non-goals (v1)
- No cloud/server, no telemetry, no accounts, no store publication (personal unpacked build only).
- No login automation, no credential storage, no CAPTCHA/2FA handling.
- No other budget apps, no Safari/Firefox/mobile, no EveryDollar transaction deletion, no budget-item edits.
- No automatic writes without explicit approval.

### Success criteria (personal v1)
- On the last 30 days of Amazon charges: **≥95% of auto-proposed matches are correct**
  when spot-checked by the maintainer; ambiguous cases are flagged, not guessed.
- Every write is visible in EveryDollar's UI immediately and is revertible from the audit log.
- Extension makes zero network calls except to `everydollar.com`, `amazon.com`, and
  (optional) `http://localhost:11434`.

---

## 2. Architecture

```
┌────────────────────────── Browser (Brave/Chrome, user's profile) ──────────────────────────┐
│                                                                                             │
│  amazon.com tab (user already logged in)                                                    │
│    └─ content script (isolated)  "amazon-capture.js"                                        │
│         parses order/payment pages in the DOM → sends structured data to service worker      │
│                                                                                             │
│  everydollar.com tab (user already logged in)                                                │
│    ├─ content script (isolated) "ed-bridge.js"   ↔ messages with service worker             │
│    └─ injected MAIN-world script "ed-page.js"                                                │
│         reads window._CSRF; performs same-origin fetch() to /app/api/... (session cookies    │
│         come along automatically; header x-csrf-token)                                       │
│                                                                                             │
│  MV3 service worker "background.js"                                                          │
│    message router · match engine · classifier · storage (chrome.storage.local) · audit log   │
│                                                                                             │
│  Popup UI (vanilla HTML/CSS/JS)                                                              │
│    [Scan] → proposals list (Approve / Reject / Edit category) · settings · dry-run toggle    │
│    [Audit] → change log with [Revert]                                                        │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

**Why the page-context fetch:** the everydollar tab's own session cookie (`SESSION`) and
`window._CSRF` are only available to the page. Injecting into `world: "MAIN"` (via
`chrome.scripting.executeScript`) and calling the web app's own endpoints from there
avoids exporting/storing cookies or tokens entirely.

### APIs used (all verified against the community MCP's client; re-verify at M0)

EveryDollar (base `https://www.everydollar.com/app/api`, header `x-csrf-token: window._CSRF`):

| Purpose | Call |
|---|---|
| Unassigned transactions | `GET /transactions/search/findByDateRange?startDate=…&endDate=…` (filter client-side on unallocated/empty allocations; exact response shape to verify at M0) |
| One transaction | `GET /transactions/{id}` |
| Budget for month (for line items + reports) | `GET /budgets/search/getBudgetByDate?date=YYYY-MM-01` |
| Budget list | `GET /budgets` |
| Budget by id | `GET /budgets/{id}` |
| **Update transaction** | `PUT /transactions/{id}` with note + allocations |
| Restore (revert) | same `PUT` with prior note/allocations from audit log (never DELETE) |

Amazon (no API — DOM parsing only, pages the user has opened):
- `amazon.com/gp/css/order-history` / "Your Orders" list (order id, date, total, items where shown)
- Order detail page (line items, per-shipment totals, tax)
- **`amazon.com` "Your Account ▸ Your Payments ▸ Transactions"** — exact card charges with
  clickable order numbers (primary source for charge↔order linkage)
- Handle localized/marketplace pages only as needed (assume amazon.com first).

---

## 3. Components & data model

### Files
```
manifest.json            MV3, permissions: scripting, storage
                          host_permissions: https://www.everydollar.com/*, https://www.amazon.com/*
src/
  background.js          service worker: router, state, matching, classification, storage, audit
  content/ed-bridge.js   isolated-world relay on everydollar.com
  content/ed-page.js     MAIN-world fetch helper (CSRF + /app/api calls)
  content/amazon.js      DOM scrapers for Amazon orders/payments pages
  popup.html/.css/.js    review queue, settings, audit view
  lib/matcher.js         pure functions (unit-testable under node)
  lib/classifier.js      rules cache + optional Ollama caller
  lib/store.js           chrome.storage.local wrapper, ledger
  lib/ed-client.js       endpoint wrappers (used via messaging)
tests/ (node)            matcher + classifier fixtures
```

### Data shapes (draft; finalize from real payloads at M0)
```json
// Transaction (from ED)
{ "id": "…", "date": "2026-12-03", "merchant": "Amazon.com", "amountCents": -8427,
  "note": "", "allocations": [ /* empty = unassigned */ ], "accountId": "…" }

// AmazonCharge (from payment-history page)
{ "amazonTxnId": "…", "orderId": "113-…", "date": "2026-12-02", "amountCents": 8427,
  "cardLast4": "1234", "pageUrl": "…" }

// AmazonOrder (from order page)
{ "orderId": "113-…", "date": "2026-12-02", "totalCents": 8427,
  "items": [{ "title": "Scotch-Brite sponges, 6 ct", "priceCents": 749, "qty": 1 }],
  "shipments": [ /* optional per-charge totals */ ] }

// Proposal
{ "txnId": "…", "orderId": "…", "note": "Sponges, dish soap, kitchen towels",
  "allocations": [{ "itemId": "…", "itemName": "Household", "amountCents": 8427 }],
  "confidence": 0.91, "reasons": ["amount exact", "date +1d", "unique candidate"],
  "status": "proposed" }

// Audit entry (chrome.storage.local, append-only, exportable JSON)
{ "ts": "…", "txnId": "…", "before": {...}, "after": {...}, "approvedBy": "user" }
```

### Matching algorithm (lib/matcher.js)
1. Candidate pool: AmazonCharges not already consumed by a previous match (ledger by `amazonTxnId`).
2. For each unassigned ED transaction (merchant matches `AMAZON|AMZN`):
   - Candidates within a generous date window (default **±10 days**, configurable to ±30) with
     exact-or-grouped amount. Date is a ranking hint only — Amazon's order date and card charge
     date often differ, sometimes by over a week with split shipments.
   - Exact: `amountCents === chargeAmountCents` (card charges already include tax/shipping).
   - Grouped: sum of ≥2 unconsumed charges from the same order (or same date window) equals `amountCents`.
   - Score: amount exactness > date proximity (closest date wins) > unique candidate.
   - No card/digits signals (not needed; one household Amazon account, amount+date only).
3. Anything with >1 plausible candidate, or a grouped match that isn't clean, → flagged
   `needs_review` (no auto-note, no write).
4. Never touch non-Amazon merchants; never touch transactions already having a note or allocation
   unless user opts in ("include already-categorized").

### Classification (lib/classifier.js)
- **Rules cache** first: keyword (from item titles) → EveryDollar `itemId`; seeded and corrected
  by the user's approvals; stored locally.
- **Fallback** (optional): call Ollama `/api/chat` with `qwen3.5:4b`, prompt = list of the budget's
  line items + top-k few-shot examples from imported ED CSV history + the item titles; expect strict
  JSON `{itemId, note, confidence}`. Only send item titles/line item names — **no amounts, no
  transaction IDs, no account data**.
- Thresholds (configurable): auto-suggest ≥0.85, review 0.5–0.85, unassigned <0.5. Note: "auto" here
  still means *pre-selected in the review UI*, not written silently (v1).

---

## 4. Milestones

Each milestone is usable on its own; write-back stays off until M2.

### M0 — Probe: does EveryDollar's internal API still work? *(first thing we do)*
- Write `manifest.json` + `ed-bridge.js` + `ed-page.js` + minimal popup.
- On the everydollar.com tab: capture `window._CSRF`, call `findByDateRange` for this month,
  display unallocated Amazon rows (count + list) in the popup.
- **Acceptance:** popup displays real unassigned Amazon transactions; network tab shows 200s;
  no write calls exist in the code yet.
- **Effort:** ~0.5 day. **Risk:** this is the main go/no-go check (EveryDollar changed its login
  UI recently; API endpoints may have shifted).

### M1 — Amazon capture (read-only)
- `amazon.js` scrapers for the payments-transactions page and order history/detail pages.
- Popup "Scan Amazon" button (or auto on tab load) → stores charges/orders locally.
- **Acceptance:** for a 2-week window, parsed charges/orders match what the user sees on screen
  (manual spot-check of ≥15 rows, 0 wrong amounts, 0 wrong order IDs).
- **Effort:** ~1 day (interactive against live pages). **Risk:** DOM churn; keep selectors in one
  config block, fail loudly (report "0 parsed" rather than partial garbage).

### M1.5 — Matcher (dry-run)
- `lib/matcher.js` + node unit tests with fixtures from M1.
- Popup shows proposals: transaction + matched order/items + confidence + reasons.
  No write capability in manifest code path yet.
- **Acceptance:** on the last 30 days, ≥95% of proposed matches correct; ambiguous ones in
  `needs_review`; none of the proposals duplicate a previously matched charge.
- **Effort:** ~0.5 day.

### M2 — Write-back with approve + audit + revert
- Popup: per-proposal note field + budget line item picker (populated from current month's budget),
  `Approve` / `Reject`; bulk approve for high-confidence.
- On approve: `PUT /transactions/{id}` with note + allocation (single line item v1; split UI later),
  record before/after in audit ledger.
- Audit view: list of changes with `Revert` (PUTs the `before` state).
- **Acceptance:** approve one proposal → refresh EveryDollar → note + category present; revert →
  original state restored; killing the extension mid-run leaves no half-written state; dry-run
  toggle on by default.
- **Effort:** ~1–1.5 days (UI is most of it). **Risk:** wrong writes → mitigated by approve-first,
  ledger, revert, and pre-work CSV backup.

### M3 — Classifier + rules learning
- Rules cache from approvals; category picker in review UI writes rules.
- Optional Ollama classifier w/ strict JSON + validation against real `itemId`s.
- Import ED CSV export → backtest: what % of historical Amazon txns would the classifier get right?
- **Acceptance:** backtest accuracy reported; wrong IDs rejected; classifier off by default.
- **Effort:** ~1 day.

### M4 — (Optional, after v1) Daily report + notifications
- Month-to-date vs budget per line item, simple pace-based projection to month-end, items already over.
- Run from extension (or small script reusing same API from the open ED tab); notify via ntfy/email.
- **Effort:** ~0.5–1 day. Decide after M2 whether to include.

---

## 5. Test & safety protocol

- **Before first write:** export EveryDollar CSV (transactions, this month) as backup; keep in repo `backups/`.
- **Dry-run default:** global toggle; M0–M1.5 code cannot write.
- **Test account practice:** test only on yourself, only your own account; a few transactions/day, not bulk.
- **Rate:** ≥2s between ED API calls, max a handful per scan; never loop Amazon pages automatically.
- **Fail closed:** any unexpected JSON shape / HTTP 401·403 / parse count mismatch → abort scan, show error.
- **No sessions/tokens stored by us:** CSRF read fresh from page per action; cookies stay in browser.
- **Audit + revert** for every write; no DELETE calls anywhere in the codebase.
- **Limited hosts:** manifest permissions only `everydollar.com` + `amazon.com`; no `<all_urls>`;
  no external origins except optional `localhost:11434`.
- **Acceptable ToS risk:** own account, manual-paced, no automation of login or bulk scraping.
  Abort feature if EveryDollar rate-limits or challenges.
- **Review checklist each milestone:** network endpoints touched, storage keys written,
  no new permissions, no third-party calls (inspect via `chrome://extensions ▸ service worker console`).

---

## 6. Decisions (resolved 2026-12-16)

1. **Browser:** develop/test in Brave; manifest is plain MV3 Chrome so it works unchanged in Chrome
   (and other Chromium browsers). Watch Brave Shields on everydollar.com during M0 — if the probe
   fetch is blocked, add a per-site shield exception for this site (don't disable globally).
2. **Scope:** note + **single line item** per transaction (no split UI).
3. **Writes:** always approve-first in the popup. Dry-run toggle stays default ON until M2 acceptance.
4. **Amazon account:** one shared household Amazon account — no multi-account handling needed.
5. **Matching signals:** **amount + approximate date only** (no card/digits). Amazon order date
   ≠ charge date (can be days later, sometimes longer with split shipments), so the date window is
   a *ranking* hint not a filter: default **±10 days**, configurable up to ±30; exact amount is the
   primary key; date proximity breaks ties; ambiguity → needs_review.
6. **Budget line items:** fetched live from the current month's EveryDollar budget (names may
   change month to month).
7. **M4 (daily report/notifications):** **email via SMTP** from a local script (decided
   2026-12-16). Deferred until after M0–M3 but the channel is settled.
   **M0 outcome (2026-12-16):** EveryDollar endpoints confirmed live (CSRF via `window._CSRF`,
   all 200). Schema notes in `SCHEMA.md`. Discovered: user encodes description in the transaction
   `merchant` field as `"Amazon - <text>"` (note field stays null), so write-back targets
   `merchant`. `deletedAt !== null` rows must be ignored. Amazon refunds appear as positive
   amounts; Amazon Prime / Prime Video charges are subscriptions, not product orders.
8. **Repo:** `~/Documents/Projects/amazon-everydollar-extension/`.

---

## 7. Working agreement

- I write code + tests; you run Chrome with the unpacked extension and paste DOM/console/network
  findings (I can't see your logged-in pages).
- We stop after M0 and M1 for a go/no-go review before touching write-back.
- Everything local; you can delete the extension folder at any time.
