---
"@stll/cli": minor
---

`invoices.prefill` reports each `issueBlockers` entry as an object naming its `code`, the `party` whose record supplies it (`settings`, `seller`, `buyer` or `invoice`), the `field` to fill and, for a particular the seller country's law requires, the `rule` that requires it; it also returns the `clientId` the buyer is copied from. `invoices.transition` refuses to finalize an invoice that lacks a required particular (seller and buyer identifiers and addresses, register entry, taxable supply date, a reverse-charge buyer's VAT ID, a credit note's original) with a 409 whose `issues` list every blocker by `party.field` and code.
