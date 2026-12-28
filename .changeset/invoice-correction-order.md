---
"@stll/cli": minor
---

A corrected invoice is credited before its replacement is issued: `stella capability invoices transition` finalizes the credit note first, and `stella capability invoices get` names what a replacement waits for (`replacementIssue`), the invoice that replaces a credited one (`creditNoteReplacement`) and the way on after a voided replacement.
