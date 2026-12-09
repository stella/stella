---
"@stll/cli": major
---

`stella capability <domain> <action>` commands are built from the capability catalog the server serves to the signed-in caller, read once and cached under its digest, and read again when the server advertises a new one. Every capability call carries that digest; a call built from an earlier catalog is refused before it runs, and the next command reads the current catalog. The CLI no longer ships capability schemas of its own, so capability commands need a server that serves the catalog.
