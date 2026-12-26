---
"@stll/ui": minor
---

`disabledReason` moves from `EntityActionsButton` to `EntityActions`, so while an object is busy its "…" button, right-click and the context-menu key all stay closed, and a list that is already open closes. Pass the reason to `EntityActions` instead of the button.
