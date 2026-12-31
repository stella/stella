---
"@stll/cli": patch
---

When requesting an upload URL for a new file version, pass `expectedCurrentVersionId` to stop the upload if the document has changed since you opened it.
