# Changelog

## Unreleased

- Refund / return support: positive Amazon refund payment rows match positive EveryDollar
  transactions (same naming as charges) with a green **Refund** pill; the original
  purchase's budget category is suggested when known, otherwise the user's Return/Refund
  category (and the original purchase is pointed at it too when still unassigned).
  Partial refunds use the item subset-sum picker to pre-select the returned item(s).
- **Why this matched?** tooltip: a **?** button in the top-right of each review card lists
  the match, item-selection and budget-suggestion reasons on hover or keyboard focus.
- The popup re-opens automatically when a scan finishes after the Amazon tab took focus
  (Chrome 127+ `action.openPopup()`), unless the full-tab view is active or a popup is
  already open.
- Manual title edits are now preserved when items are toggled/confirmed and after Apply the
  card shows the merchant/note that was actually written to EveryDollar (from the write
  result / audit log) instead of the original suggestion.
- Budget category dropdown pulls the logged-in user's real EveryDollar budget categories
  live (current month, falling back to the latest existing month) and stays in sync across
  popup and full-page views.
- Moved hardcoded conventions into saved Advanced settings with sensible defaults:
  description prefix (`Amazon - `), EveryDollar lookback date, Amazon history cap, and
  match date windows. The order-parser title version is now a single shared constant.

## 0.2.0 — 2026-12-17

- Renamed the extension to **Amazon to EveryDollar**.
- Added System / Light / Dark appearance setting and a modernized popup.
- Replaced the item checklist with a collapsed multi-select picker showing each
  item's price.
- Multi-item charges now auto-select the subset most likely covered by the
  charge (exact subtotal, or subtotal plus plausible sales tax) and show an
  attention badge until the user confirms or changes the selection.
- Popup and full-page tab now stay in sync via `chrome.storage`.
- After Apply, EveryDollar is force-refreshed in the background without moving
  focus away from the extension.
- Reverting the last applied batch now restores reverted transactions to their
  pre-apply state in the review list.
- Improved deterministic title summarizer: compact category rules plus a
  generic head-phrase fallback.
- Cleaner, friendlier apply/revert status text (no HTTP codes).
- Amazon order parser improvements: per-item prices, tighter extraction, and
  parser versioning to refresh stale cached orders.
