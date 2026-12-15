---
"@stll/cli": patch
---

MCP SDK diagnostics no longer reach stdout: warnings go to stderr with the `stella:` prefix and debug notes are dropped, so command output stays parseable.
