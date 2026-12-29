---
"@stll/cli": patch
---

A credit note keeps the seller of its original invoice: `stella capability invoices create` and `update` refuse another one with `credit_note_seller_differs`, and so does issuing such a draft. The original's seller is accepted even when its profile was archived.
