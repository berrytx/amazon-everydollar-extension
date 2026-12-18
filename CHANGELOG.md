# Changelog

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
