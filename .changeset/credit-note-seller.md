---
"@stll/cli": patch
---

`stella capability invoices update` keeps a credit note's seller the same as its original invoice's: another one is refused with `credit_note_seller_differs`, and so is issuing such a draft. The original's seller is accepted even when its profile was archived.
