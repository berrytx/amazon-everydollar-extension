# EveryDollar API schema (verified by M0 probe, 2026-12-16)

Base: `https://www.everydollar.com/app/api`
Auth: `SESSION` cookie (HTTP-only, on `/app` path) + `x-csrf-token: window._CSRF` header.
Probe results: `csrfPresent: true` (from `window._CSRF`), all endpoints 200.

## GET `/transactions/search/findByDateRange?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD`

```jsonc
{
  "startDate": "2026-12-01",
  "endDate": "2026-12-16",
  "transactions": [
    {
      "id": "uuid",                 // transaction id (used in PUT /transactions/{id})
      "date": "2026-12-14",
      "merchant": "Amazon",         // note: ED users stuff description into merchant, e.g. "Amazon - bible"
      "amount": -2056,              // cents; negative = expense, positive = income/refund
      "allocations": [              // empty array = UNASSIGNED
        {
          "amount": -2056,
          "budgetId": "uuid",
          "budgetItemId": "urn:everydollar:budget:<budgetId>:item:<numericId>",
          "date": "2026-12-14",
          "id": "urn:everydollar:budget:<budgetId>:allocation:<numericId>",
          "label": "Gifts",
          "merchant": "Amazon - bath toys",
          "transactionId": "urn:everydollar:budget:transaction:<uuid>",
          "whole": true                 // false when the transaction is split across multiple items
        }
      ],
      "bankAccountId": "numeric-string",
      "bankTransactionId": "numeric-string",
      "checkNumber": null,            // present on card charges (long numeric ref)
      "deletedAt": null,              // NON-NULL = tombstoned/replaced row → must filter out
      "description": null,
      "financialAccountId": null,
      "note": null                    // ED note field; observed null on all txns — user writes descriptions into `merchant`
    }
  ]
}
```

Key rules derived:
- **Filter:** only `deletedAt === null` rows are live.
- **Unassigned:** `allocations.length === 0`.
- **Amazon detection:** `/amazon|amzn/i.test(merchant)`. Merchant strings already describe prior entries
  as `"Amazon - <short description>"` (e.g. `"Amazon - bible"`, `"Amazon - diapers"`) — that's this
  the user's convention, and `note` stays null. So write-back should set **`merchant`** to
  `"Amazon - <description>"` (and optionally leave `note` alone).
- **Refunds/returns** appear as **positive** amounts with merchant `Amazon` (sometimes repeated equal
  amounts the same day). Treat separately from charges; don't auto-assign without a clear order match.
- **Amazon Prime / Prime Video** charges use merchant `Amazon Prime` / `Prime Video Channels` — not
  product orders; exclude from order matching (route by rule later).
- Multiple Amazon charges per day are normal (split shipments). All Amazon charges in the sample
  came from a single bank account; amounts are exact cents incl. tax.

## GET `/budgets/search/getBudgetByDate?date=YYYY-MM-01`

```jsonc
{
  "id": "budgetId (uuid)",
  "date": "2026-12-01",
  "bufferAmountCents": 0,
  "lifecycleStatus": "OPEN",
  "groups": [
    { "id": "urn:everydollar:budget:<budgetId>:group:<n>", "label": "Food", "type": "expense",
      "budgetItems": [
        { "id": "urn:everydollar:budget:<budgetId>:item:<n>", "label": "Groceries",
          "type": "expense" | "income" | "sinking_fund" | "debt",
          "amountBudgeted": 220000,            // cents
          "allocations": [ /* same shape as above; allocations dated across boundary months appear */ ],
          "carryOverBalance": 0,
          "note": "",
          "dueDate": { "recurring": true, "value": "2026-12-23" } | null,
          "fillPlans": [ { "amountCents": -220000, "date": "2026-12-01" } ]   // negative = funded from income
        } ] } ]
}
```

Notes:
- Budget line item ID to use in allocations: `budgetItemId` = `budgetItems[].id` (the long `urn:` string).
- `amountBudgeted` is in cents. For expense items, spending = sum of negative `allocations[].amount`.
- `carryOverBalance` non-zero appears on sinking funds / debt items.
- `budgets` endpoint returns `{ budgetExistence: { "<year>": { "<month>": "<budgetId>" } }, ... }` — use
  it to look up older months (e.g. for projection / history backfill).

## M2 write-back (verified live 2026-12-16)
Live test-write on a sample transaction confirmed:
- `GET /transactions/{id}` → 200, returns the full transaction object (same shape as search rows).
- `PUT /transactions/{id}` with the full transaction body + updated `merchant`/`note` (CSRF
  header present) → 200 on first attempt; response echoes updated `merchant` and `note`.
- Newlines in `note` are preserved (`\n` round-trips; verification normalizes `\r\n` → `\n`).
- Fresh `findByDateRange` read ~2s later showed the updated merchant/note.

M2 apply implementation:
- Approved items are written one at a time (≥2.2s between calls); CSV backup downloaded first.
- Optional budget assignment sends a single allocation in the PUT body:
  `{ amount, budgetId, budgetItemId, date, label, merchant, transactionId:
  "urn:everydollar:budget:transaction:<txnId>", whole: true }` (ids from
  `getBudgetByDate`). If the API rejects with 400/409/415/422 the client retries once with a
  minimal body (`merchant`, `note`, plus `allocations` if changed).
- Revert restores `before.merchant`, `before.note`, `before.allocations` via the same PUT
  (explicit `allocations` array, including `[]` to unassign), verified by a fresh read.
- Still to confirm on the first live allocation test: exact allocation object acceptance and
  whether the server generates `id`/`label` fields as expected; inspect `attempts`/response
  preview in `m2WriteStatus` and `edWriteAudit` if rejected.
