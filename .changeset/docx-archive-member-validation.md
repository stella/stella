---
"@stll/docx-utils": patch
---

`loadDocxArchive` now supports `entryValidation: "on-read"` to validate each member as it is read while enforcing the archive’s total decompression budget.
