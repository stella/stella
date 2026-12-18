---
"@stll/html": minor
---

`loadWithAllocationBudget(html, maxDomAllocations)` returns a `Result`: the document, or `HtmlAllocationBudgetExceeded` when the markup builds more DOM than the budget allows, or `HtmlParseFailed`. The `reject` callback is gone.
