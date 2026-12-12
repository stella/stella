---
"@stll/text-normalize": patch
---

Add a pure-ASCII fast path in `foldSearchMatchTextWithOffsetsAndOptions` to avoid per-code-point NFKD normalization and temporary wrapper allocations.
