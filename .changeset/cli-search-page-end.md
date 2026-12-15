---
"@stll/cli": patch
---

A page whose search stopped before it read every match now says so: an empty one prints `(no results reached)` instead of `(no results)`, and every format writes a `stopped:` line to stderr, including a full read and the last page of `--all`.
