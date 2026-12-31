---
"@stll/cli": patch
---

When a selected time entry or expense is already on an invoice, `invoices.create` and `client-invoices.create` now return 409 with `time_entry_invoiced` or `expense_invoiced`. `stella` exits with 10 (conflict) instead of 2 for it. Refresh the selection before trying again.
