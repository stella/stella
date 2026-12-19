---
"@stll/cli": patch
---

The capability catalog marks `flows.create` as supporting replay with an idempotency key. Retrying the same request with the same key returns the original workflow ID.
