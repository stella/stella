---
"@stll/cli": minor
---

`invoices.delete` deletes an issued invoice that may still be removed, given `confirm` and a `reason`, and releases its series number. The new `invoices.corrections.create` corrects a delivered invoice of a VAT payer with a credit note and a linked replacement draft. `invoices.get` returns `removal`, which says which of the two applies or what to do first.
