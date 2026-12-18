# Privacy Policy — Amazon to EveryDollar

Last updated: December 17, 2026

**Amazon to EveryDollar** is a local-only browser extension. It has no server,
no analytics, no telemetry, and no ads.

## What the extension accesses

To match Amazon charges to EveryDollar transactions, the extension reads:

- Your EveryDollar transactions, budget categories, and transaction IDs while
  you are signed in to `everydollar.com`.
- Your Amazon Payments transaction list and order item details while you are
  signed in to `amazon.com`.

When you approve changes, the extension updates the selected EveryDollar
transactions (description, note, and optional budget category) on your behalf
using your existing EveryDollar browser session.

## Where your data goes

**Nowhere.** All data — matched transactions, order titles, item selections,
settings, audit logs, and backups — is stored locally in your browser
(`chrome.storage.local`) or downloaded directly to your computer as a CSV
backup. Nothing is sent to the developer or any third party.

## Permissions

- `scripting` — run page-context read/write helpers on EveryDollar and Amazon.
- `storage` — save matches, per-transaction choices, settings, and audit logs
  locally in your browser.
- `downloads` — save the CSV backup of your EveryDollar transactions before
  the extension changes anything.
- Host access to `everydollar.com` and `amazon.com` — read your transactions
  and orders, and apply the changes you approve.

## Data removal

Uninstalling the extension removes its local browser storage. CSV backups in
your Downloads folder are ordinary files you can delete yourself.

## Contact

Questions or privacy concerns: open an issue at
<https://github.com/berrytx/amazon-everydollar-extension/issues>
(or use the contact email on the Chrome Web Store listing).
