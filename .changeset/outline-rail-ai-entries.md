---
"@stll/ui": minor
---

The outline rail shows a panel for a single heading, and marks an entry a model wrote through its `ai` label and the host's `renderAiMark`. A host can open the same panel from a control of its own through `Trigger`, and the arrow keys, Home and End move along the panel's entries. Opened that way, the panel hangs under the control's bar; either way it is as tall as its entries. `AttributedName` and `nameWithAuthor` hand out a heading's words only together with who wrote them, and the rail names every control of such an entry with its author. Entry ids must be unique: they key the rows, so focus stays on an entry while others arrive around it.
