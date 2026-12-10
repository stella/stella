---
"@stll/ui": patch
---

An input inside `InputGroup` is padded on every side that has no inline addon, so its text no longer sits on the border next to a lone trailing or leading addon. Search inputs keep the start padding that clears their icon. Small-size addon padding now follows the input's own size, not a small ancestor such as a small dialog.
