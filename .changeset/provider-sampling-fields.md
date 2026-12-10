---
"@stll/ai-catalog": minor
---

Adds `PROVIDER_SAMPLING_FIELDS`, the sampling fields each provider's endpoint accepts, with `providerAcceptsSamplingField`. The temperature policy and the model defaults ledger now emit `temperature` only for providers that accept it, so direct Anthropic models resolve to `"omit"`.
