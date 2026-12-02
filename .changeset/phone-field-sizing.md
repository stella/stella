---
"@stll/ui": patch
---

Let a text field's typing surface stretch across its control instead of taking a percentage height, so the text stays centred when the control grows to its coarse-pointer height. A `size="sm"` `SearchField` keeps its compact height on narrow screens, so it sits in a toolbar row beside `xs` buttons; the default size still grows to 44px there.
