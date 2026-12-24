---
"@stll/cli": minor
---

`stella capability tasks entity-links-list` and `stella capability skills
comments-list` return one page at a time: `items` and `nextCursor`, which goes
back as `cursor`. `stella task list --detail full` adds `linksTotal`, the number
of links a task has.
