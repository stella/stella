---
"@stll/cli": patch
---

Describe how `entities.organize-suggestions` reads files: it requests a description, as the caller, of each eligible file that lacks one (each description one metered AI action), waits briefly for them, and the response's `coverage` says which files were judged by name alone.
