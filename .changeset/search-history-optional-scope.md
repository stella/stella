---
"@stll/cli": patch
---

`stella capability search-history delete` and `clear` no longer need `expectedOrganizationId` and `expectedUserId`. Both stay accepted, and are compared when sent.
