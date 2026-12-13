---
"@stll/cli": patch
---

`capability sharepoint` gains `links-create`: save a document that has no SharePoint file as a new file in a SharePoint or OneDrive folder, or beside another document's SharePoint file, and keep the document up to date with it. The caller's Microsoft account must have granted file write access. A folder that already holds the name is refused and no file is replaced.
