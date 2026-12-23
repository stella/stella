---
"@stll/cli": minor
---

`stella capability expenses update` approves an expense, or returns it to draft, for owners, admins and the matter lead. Changing or writing off an approved expense needs the approval access owners and admins hold, and `stella capability expenses delete` removes a draft for whoever recorded it or with that access. An organization API key with its own permission list approves expenses once the list includes `expense:approve`; create a new key to add it.
