---
"@stll/ui": patch
---

Install tailwind-merge 3.7.1. `PopoverTitle` takes `size="sm"`, a small title with its own line height. `Kbd` and `DocumentIdentityBadge` drop a `leading-*` class their own size already replaced, and the court badge inside `DocumentIdentityBadge` keeps its inherited line height at the narrow size; rendering is unchanged.
