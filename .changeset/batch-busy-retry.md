---
"@stll/cli": patch
---

`batch` waits out a busy server like a rate limit, honouring its `retryAfterMs`, and reports `action_concurrency_busy` if it stays busy.
