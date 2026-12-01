---
"@stll/ui": patch
---

`Textarea` with `maxRows` now also keeps the lines its placeholder is written on as its minimum height (never more than `maxRows`), so a placeholder with more lines than `rows` stays inside the field.
