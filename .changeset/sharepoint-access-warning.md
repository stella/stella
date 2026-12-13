---
"@stll/cli": patch
---

`capability sharepoint` gains `readers-list`: list who besides the caller can open a matter, and so read every file imported into it from SharePoint, whatever SharePoint allows them. When the organization asks for it, `imports-create`, and a `links-update` that turns on `mode: synced`, are refused with `sharepoint_access_warning_unconfirmed` until they are sent again with `confirmAccessWarning: true`; confirm with the user first.
