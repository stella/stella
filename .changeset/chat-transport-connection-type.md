---
"@stll/chat": minor
---

`createDurableChatTransport` returns its connection as the SDK's `ResumableConnectConnectionAdapter`, so the published declarations import only declared dependencies. Code that named the previous inferred type, whose `connect` and `joinRun` returned async generators, should use the SDK type. Model test sources are no longer published.
