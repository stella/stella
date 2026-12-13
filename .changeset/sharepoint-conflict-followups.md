---
"@stll/cli": patch
---

`capability sharepoint conflicts-resolve` takes kept_both and dismissed while SharePoint's file is not a version of the document yet; only compared waits for it. dismissed closes the conflict without changing the document; a decision taken before SharePoint's changed file is a version does not stop it from becoming current once nobody edits the document. After a refused `links-push`, SharePoint's changed file becomes the document's current version once nobody edits the document, not at once. `links-push` answers superseded, not an error, when the link moved on while SharePoint's file was being pulled; its link is null when the document was unlinked meanwhile. A refused `links-push` opens no second conflict for a version whose conflict a member already decided.
