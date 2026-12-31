---
"@stll/ui": minor
---

`DestructiveConfirmDialog` and `DestructiveActionConfirmation` require `phrase`, which says where the text to type stands: `in-title` for a name in the dialog's title, `in-label` for a fixed word, a short sentence or a count in the field's label. It replaces `nameCopyInTitle`. An address, an id or a code is never typed: `DestructiveConfirm` asks there. The Copy control stands beside the text, and the empty field shows it as a hint that a screen reader does not repeat. `autoFocus` on `DestructiveActionConfirmation` starts the typing where the field appears at a later step of a dialog; on a touch screen the dialog takes the focus. `description` is optional on both dialogs, and a closing dialog keeps its words and its field; `DestructiveActionConfirmation` no longer takes `description`, `placeholder`, `fieldClassName` or `inputClassName`. A `DestructiveConfirm` that a key opens through `open` starts on Cancel on a touch screen too.
