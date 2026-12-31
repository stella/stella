---
"@stll/ui": minor
---

`RowsGridSkeleton` (from `@stll/ui/rows-shell`) draws a `RowsGrid` before its data on the same lines, so the rows stay where they are. A disabled column of `RowsGrid` opens its reason from its label (`DottedDetail`) instead of saying it beside the labels, where a long reason pushed the rows down on a phone. `DottedDetail` takes `reach="line"` for a word alone in a line that is 44px tall on touch. An empty composer `Textarea` keeps its placeholder on one line and ends it in "…". The loading box of `LandingBoxPending` has the height of the loaded one on touch.
