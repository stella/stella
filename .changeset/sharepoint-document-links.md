---
"@stll/cli": patch
---

`capability sharepoint` gains `links-get`, `links-update`, `links-delete` and `links-sync`: read a document's link to the SharePoint or OneDrive file it was imported from, choose whether it is kept up to date, unlink it, or bring it up to date now. `imports-create` takes `mode`: `snapshot` copies the file once, `synced` keeps the document up to date.
