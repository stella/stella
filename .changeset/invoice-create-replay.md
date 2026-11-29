---
"@stll/cli": patch
---

`invoices.create` replays a repeated call that carries the same idempotency key instead of creating a second draft.
