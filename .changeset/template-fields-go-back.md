---
"@stll/cli": patch
---

`template configure-fields` takes a described field back as it stands: a described field states its branch condition as `visible_when` (null for none), and an entry stating another condition than the document's is reported and not applied.
