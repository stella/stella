---
"@stll/cli": patch
---

When the organization asks members to confirm who can read files from SharePoint, `capability sharepoint links-create` is refused with `sharepoint_access_warning_unconfirmed` while anyone else can open the matter, until it is sent again with `confirmAccessWarning: true`; confirm with the user first.
