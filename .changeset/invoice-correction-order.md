---
"@stll/cli": minor
---

A corrected invoice is credited in full, its VAT included, before its replacement is issued: finalize the credit note first, then the replacement, each with `stella capability invoices transition`, which refuses the replacement until then. `stella capability invoices get` names what a replacement waits for (`replacementIssue`), the invoice that replaces a credited one (`creditNoteReplacement`) and the way on after a voided replacement.
