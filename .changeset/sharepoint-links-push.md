---
"@stll/cli": patch
---

`capability sharepoint` gains `links-push`: write a document's current version to the SharePoint or OneDrive file it is kept up to date with. The file is replaced only if it has not changed since the document last took it; a changed or locked file is refused and left as it was.
