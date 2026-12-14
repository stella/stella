---
"@stll/cli": minor
---

`resolve_case_law_decision` states how far an identifier settles the decision: `identityMatch` is `exact`, `only_held` where the number names a case and one decision of it is stored, or `sheet_unchecked`. Every decision that was not found carries `coverage`, and its `basis` is `partial` where the lookup stopped early.
