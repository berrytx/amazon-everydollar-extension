# Amazon to EveryDollar

A local-only Chrome/Brave MV3 extension that matches Amazon charges to your
EveryDollar transactions and fills in descriptions, notes and categories —
**approve first, nothing leaves your browser.**

No server, no telemetry, no stored credentials. See [PLAN.md](PLAN.md) for the
full build plan.

## Install

### From the Chrome Web Store

_Listing coming soon — add the store link here once published._

### From source (unpacked)

1. Clone or download this repository.
2. Open `brave://extensions` (or `chrome://extensions`).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the `extension/` folder in this repo.
5. Log in to `https://www.everydollar.com/app/budget` and
   `https://www.amazon.com/` in tabs.
6. Click the extension's toolbar icon → **Find & match Amazon charges**.

## Privacy & permissions

Everything is processed and stored locally in your browser. See
[PRIVACY.md](PRIVACY.md) for the full policy and a plain-English explanation of
each permission.

## Support this project

This extension is free and open source (MIT). If it saves you time, you can
leave an optional tip:

- _Tip link coming soon (Ko-fi / GitHub Sponsors)._

Bug reports and pull requests are welcome — see the issue templates in
`.github/ISSUE_TEMPLATE/`.

## Development

- No build step is required; `extension/` is the loadable extension as-is.
- Run tests: `node tests/matcher.test.js && node tests/m2-sim.js`
- Build a Chrome Web Store upload zip: `./scripts/package-extension.sh`
  (outputs `dist/amazon-to-everydollar-<version>.zip`).
- Store listing copy and submission checklist: [docs/CHROME_WEB_STORE.md](docs/CHROME_WEB_STORE.md).

## License

[MIT](LICENSE)

## What it does

The popup is a single approve-first workflow (no test/probe buttons exposed):

1. **Find & match Amazon transactions** — checks EveryDollar for new unassigned
   transactions titled exactly `Amazon`, finds matching Amazon orders (fresh scan of
   Your Payments > Transactions, auto-scrolling only until the targets are found), fetches
   item titles in parallel background tabs, and builds a review list.
2. **Review & apply** — each match shows an editable description (`Amazon - <short
   category>`), the note (first 40 chars of the item title on line 1, Amazon order link on
   line 2), a collapsed **Items in this charge** dropdown with each item's price when the
   order contains multiple items, and an optional **budget category** picker (one
   allocation for the full amount). Multi-item charges pre-select the subset most likely
   covered by the charge (exact subtotal, or subtotal + plausible sales tax); when the
   selection is not yet confirmed the picker shows an amber attention badge
   (`Needs selection` / `Confirm items`). The selected titles drive the combined short
   label like `Amazon - Gift card + Blazer` and the note snippet; choices are remembered
   per transaction in `chrome.storage.local.txnItemChoices`. Approve/unapprove cards, then
   **Apply**. The popup and the expanded full-page tab stay in sync through
   `chrome.storage.local` (`autoStageResult`, `txnItemChoices`, `reviewDrafts` for
   approve/name/budget edits, write status, theme, etc.). Refunds (positive Amazon payment
   rows) match the same way and carry a green **Refund** pill; when the original purchase is
   known, the same budget category is pre-suggested (otherwise the user's Return/Refund
   category). Each card has a **?** button ("Why this matched?") that explains the match,
   item selection and budget suggestion on hover/focus. A title you edit by hand is kept
   when you toggle/confirm items and after Apply the card shows the merchant/note that was
   actually written to EveryDollar.
3. **Apply (M2 write-back, approve-first)** — downloads a CSV backup of the EveryDollar
   transactions to Downloads **before any write**, writes each approved transaction one at
   a time (≥2.2s apart) in the background without stealing focus from the extension:
   `GET /transactions/{id}` then `PUT /transactions/{id}` with `merchant`, `note` and
   optional single allocation. Progress is visible in the popup/full-page view and the
   toolbar badge (e.g. `3/14`). After the last write it force-reloads the EveryDollar tab
   (bypassing cache) without focusing it, then re-reads EveryDollar fresh and verifies each
   item. Every write gets an entry in `chrome.storage.local.edWriteAudit` (before/after,
   HTTP status, verification).
4. **Undo** — **Revert last applied batch** restores the original merchant, note and
   allocations from the audit log (same rate limit, with fresh-read verification); reverted
   entries are marked so they are not reverted twice.

The whole pipeline runs in the background service worker (`src/stage-pipeline.js`), so it
survives the popup closing when a tab is activated. Status/progress lives in storage
(`autoStageStatus`, `autoStageResult`, `m2WriteStatus`, `autoStageLog`, `edWriteAudit`) and
the popup polls/restores it whenever reopened. While working, the extension icon shows a
progress badge (`1/4`…`4/4` during scanning, `3/14` during writes, `✓` when done, `!` on error).

## Load it (Brave / Chrome)

For a quick local install while developing:

1. Open `brave://extensions` (or `chrome://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `extension/` folder in this repo.
4. Log in to `https://www.everydollar.com/app/budget` and `https://www.amazon.com/` in tabs.
5. Click the extension's toolbar icon → **Find & match Amazon transactions**. Required pages
   (`https://www.everydollar.com/app/budget` and
   `https://www.amazon.com/cpe/yourpayments/transactions`) open automatically if needed; the
   EveryDollar budget tab is opened in the background and only brought to the front when
   applying changes.

## Pipeline details

### Matching
- Targets = unassigned EveryDollar rows whose merchant is exactly `Amazon`. Rows already
  renamed `Amazon - <desc>`, allocated rows, and other Amazon merchants (`Amazon Prime`,
  `Prime Video Channels`, …) are skipped (`skipped_already_matched` / `skipped_allocated` /
  `skipped_not_target`) and never consume Amazon charges.
- The Amazon Transactions grid is only scanned when targets exist, stopping as soon as all
  target amounts are found (within ±30d, loaded back past earliest target −10d) or the
  target-derived min date is reached. Popup "Load Amazon history back to" is an optional cap.
- Match = exact signed amount + date as ranking hint (±10d preferred, ±30d hard). Ambiguity
  and grouped 2–3 charge sums are flagged needs-review, never guessed.
- Order item titles are fetched in parallel (up to 12 background tabs at once).
- Short labels are deterministic: a compact set of common-category rules
  (`EDMatcher.summarizeTitle`) plus a generic head-phrase fallback
  (`EDMatcher.fallbackHeadTitle`) that strips separators, specs, and marketing words. It is not an
  exhaustive product list — uncommon items fall through to their extracted head phrase.
  Multi-item orders let you check all items that made up a charge; `EDMatcher.suggestItemsForCharge`
  pre-selects the likely subset (exact subtotal or subtotal + 1–15% tax), and the picker shows
  an attention badge until the user confirms or changes it. The selected short labels are joined
  with ` + ` for the description and note snippet. The selection is persisted per EveryDollar
  transaction (so separate charges from the same order can pick different items) and applied on
  later runs.

### Writing (M2)
- Backup CSV (`ed-backup-<timestamp>.csv`) is downloaded before the first write; if the backup
  cannot be saved, the batch aborts without writing.
- Each write: `GET /transactions/{id}` → `PUT /transactions/{id}` with the full transaction
  body plus updated `merchant`, `note` and (if chosen) a single `allocations` entry
  (`amount`, `budgetId`, `budgetItemId`, `date`, `label`, `transactionId`, `whole: true`).
  If the API rejects with 400/409/415/422 it retries once with a minimal body (still including
  allocations when an allocation was requested).
- ≥2.2s between API calls; the EveryDollar tab is brought to the front, and an injected
  overlay shows current progress and each updated/failed transaction in real time.
- After writing, a fresh read-only probe verifies merchant, note and allocation for every
  successful item; results are stored in `m2WriteStatus` and the audit log.
- **Revert** restores `before.merchant`, `before.note` and `before.allocations` for the last
  applied batch (or a given `batchId`) and verifies with a fresh read.

### Popup
- Toolbar icon (`src/icons/icon{16,32,48,128}.png`): blue tile with white arrow + orange smile;
  badge shows step progress / ✓ / !.
- Compact layout (800px wide; the popup grows with content up to Chrome's height cap and the
  review list scrolls internally). `⤢` in the header opens the same UI in a full tab
  (`popup.html?full=1`) where review cards lay out in a responsive two-column grid with no
  height cap. Both views stay live-synced (item selections, approvals, Name/Budget edits,
  scan/write progress, results, audit, theme) via `chrome.storage.onChanged` plus focus
  refresh; open dropdowns and the focused field are preserved across sync re-renders.
- Main button: **Find Amazon charges**.
- When a scan brings the Amazon tab to the front (dismissing the popup), the popup is
  re-opened automatically when the scan finishes (Chrome 127+ `action.openPopup()`; skipped
  when the full-tab view is active or a popup is already open).
- Compact review cards: approve checkbox, date/amount (refunds get a green **Refund** pill),
  editable Name, Budget category picker, match-confidence %, a **?** "Why this matched?"
  tooltip, multi-select item checklist only when the order has multiple items, and a
  one-line note/order link.
- **Apply N changes** button + live apply/revert status panel.
- **Revert last batch** appears when there is an applied batch in the audit.
- **Advanced** (collapsed): description prefix, EveryDollar lookback date, Amazon lookback
  cap, match date windows, preview JSON, backup CSV, copy log, pipeline log.

### Storage keys (`chrome.storage.local`)
- `amazonScans`, `amazonOrders`, `edProbe` — captured data
- `autoStageStatus`, `autoStageResult`, `autoStageLog` — scan/match pipeline state + log
- `m2WriteStatus` — live apply/revert progress + per-item results + verification
- `edWriteAudit` — append-only write audit (before/after, batchId, reverted flag)
- `txnItemChoices` — per-transaction selected item titles for multi-item orders
- `orderTitleChoice` — legacy per-order single item choice (still honored if no per-transaction choice exists)

### Tests
- `node tests/matcher.test.js` — matcher, skip rules, title summarizer, note format,
  multi-item selection helpers, budget item extraction, allocation builder (27 tests).
- `node tests/m2-sim.js` — offline vm simulation of `pageUpdateTransaction` (allocation write +
  revert restore) and the apply/revert pipelines (CSV backup, failure isolation, verification,
  audit, revert) with stubbed chrome/fetch.

## Saved fixtures

- `fixtures/m0-probe-dec2026.extract.json` — anonymized extract of the Dec 2026 M0 probe
  (budget groups/items, transactions, pending unassigned Amazon charges/refunds).
  IDs, names, labels and check numbers are replaced with test values.
- `fixtures/amazon-scan-nov-dec2026.payments.json` — anonymized payments-transactions
  capture (Nov 15 – Dec 16, 2026: 60 rows = 56 charges + 4 refunds), with fake order IDs,
  generic card labels and scaled amounts.

## Layout

```
extension/
  manifest.json
  src/background.js   # message router + MAIN-world injection (ED probe, Amazon scan/dump)
  src/matcher.js      # pure matcher (browser global EDMatcher + node module)
  src/popup.html/css/js
fixtures/
  m0-probe-dec2026.extract.json
  amazon-scan-nov-dec2026.payments.json
tests/
  matcher.test.js
  m2-sim.js
```
