---
"@stll/cli": patch
---

`stella capability chat threads update` accepts the optional `expectedThread`: with `stored`, a chat that no longer exists answers 404 with `chat_thread_not_found` and is not created again.
