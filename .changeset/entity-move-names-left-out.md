---
"@stll/cli": patch
---

`stella capability entities copy` lists the values and files the target matter has no column for, as `droppedColumns` and `droppedFiles`. With `deleteSource`, which moves the item, the command is refused until you confirm the listed values: repeat it with the `confirmedDroppedColumns` value from the answer. A file without a file column in the target matter cannot be moved; copy the item instead, or give the target matter a file column of the same name.
