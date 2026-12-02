---
"@stll/ui": minor
---

A toast's action now runs once and closes its toast, with focus moving on as it does when the toast is dismissed. A toast that reports a running job can keep itself open with `action.resultReportedInToast`, and the caller writes the action's result into the same toast. Toast options no longer take `actionProps`: pass `action: { label, onClick }`, or `action: undefined` to clear one.
