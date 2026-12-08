---
"@stll/text-normalize": minor
---

Add `regExpEscape`: it returns the same output as ES2025 `RegExp.escape`, and it also works in engines without that API (Chromium before 136, Firefox before 134, Safari before 18.2).
