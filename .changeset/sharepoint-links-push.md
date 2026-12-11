---
"@stll/cli": patch
---

`capability sharepoint` gains `links-push`: write a document's current version to the SharePoint or OneDrive file it is kept up to date with. The push is refused if the file has changed before its upload session opens; a changed or locked file is refused and left as it was.
