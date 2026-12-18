# Chrome Web Store listing — copy & checklist

This file contains copy-paste text for the Chrome Web Store Developer Dashboard
(<https://chrome.google.com/webstore/devconsole>).

## One-time developer registration

Publishing to the Chrome Web Store requires a **one-time US$5 developer
registration fee** for the Google account that owns the items. The listing
itself is free for users. (There is no per-extension fee and no annual fee.)

## Store listing fields

**Name**

```
Amazon to EveryDollar
```

**Short description** (132 character limit)

```
Itemize Amazon charges in EveryDollar: match orders, fill descriptions, notes and categories. Local only.
```

**Category**

```
Productivity
```

**Language**

```
English (United States)
```

**Detailed description**

```
Amazon to EveryDollar takes the guesswork out of "Amazon" charges in your EveryDollar budget.

It matches each unassigned Amazon charge to the right Amazon order, sums up item titles into a short description, adds the order link to the note, and lets you pick a budget category. Nothing is written until you approve each match, and every batch is backed up to CSV first.

FEATURES
• Matches Amazon charges to orders by amount and date
• Creates a short description like "Amazon - Gift card + Blazer"
• Pre-selects the items most likely covered by a multi-item charge
• Adds a note with the item name and Amazon order link
• Optional budget category for each transaction
• Approve-first workflow with a one-click revert of the last batch
• Saves a CSV backup before writing anything
• Works in the background without stealing focus
• Local-only: no server, no account, no telemetry

HOW TO USE
1. Sign in to EveryDollar and Amazon in your browser.
2. Open the extension and click Find Amazon charges.
3. Review the matches, adjust descriptions or items, and click Apply.
4. Reload or let the extension refresh EveryDollar to see the updates.

NOTE
This extension uses the EveryDollar and Amazon pages you are already signed in to. If either site changes its layout, updates may be needed.
```

**Privacy policy URL**

```
https://github.com/berrytx/amazon-everydollar-extension/blob/main/PRIVACY.md
```

## Permissions justification (Privacy practices tab)

**Single purpose**

```
Matches Amazon purchases to EveryDollar transactions and fills in the transaction description, note and optional budget category after the user approves each match.
```

**`scripting`**

```
Runs small page-context helpers on EveryDollar and Amazon to read transactions and order details and to apply the user-approved updates.
```

**`storage`**

```
Stores matched transactions, per-transaction item choices, settings and the write audit log locally in the browser.
```

**`downloads`**

```
Saves a CSV backup of EveryDollar transactions to the user's Downloads folder before any changes are written.
```

**Host permission — `https://www.everydollar.com/*`**

```
Reads the user's EveryDollar transactions and budget categories and updates the transactions the user approves.
```

**Host permission — `https://www.amazon.com/*` (and `https://amazon.com/*`)**

```
Reads the user's Amazon Payments transactions and order item details to match them to EveryDollar charges.
```

**Remote code**

```
No, the extension does not use remote code.
```

**Data collection (Privacy practices tab)**

The extension does not transmit data to the developer or any third party.
Select "Does not collect user data" if that option is available; when asked
what it accesses, note that all processing and storage happen locally in the
browser.

## Required assets

- [x] 128×128 store icon — `extension/src/icons/icon128.png`
- [ ] At least one screenshot, 1280×800 or 640×400 PNG/JPEG
  - Suggested shot: popup with the review list, a matched transaction and an
    expanded "Items in this charge" picker.
  - Optional second shot: full-page expanded view with the status panel.
- [ ] Small promo tile 440×280 (optional)
- [x] Extension package zip — build with `./scripts/package-extension.sh`

## Submission checklist

1. Register at the Developer Dashboard and pay the one-time $5 fee.
2. Verify the developer contact email.
3. Click **New item**, upload the zip produced by
   `./scripts/package-extension.sh` (manifest.json must be at the zip root).
4. Fill in the store listing fields above and upload screenshots.
5. Fill in Privacy practices using the justifications above.
6. Make sure the privacy policy URL resolves publicly (repo must be public).
7. Submit for review. Reviews can take from a few hours to a few days.
8. After approval, add the store link to the README and the repository
   "Website" field.
