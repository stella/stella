---
"@stll/ui": minor
---

`DestructiveConfirmDialog` and `DestructiveActionConfirmation` require `phrase`, which says where the text to type stands: `in-title` for a name in the dialog's title, `in-label` for a web address, an id or a fixed word in the field's label. The Copy control stands beside it, and the text is no longer repeated in a box or a placeholder. `autoFocus` on `DestructiveActionConfirmation` starts the typing where the field appears at a later step of a dialog; on a touch screen the dialog takes the focus. `description` is optional on the dialog; `DestructiveActionConfirmation` no longer takes `description`, `placeholder`, `fieldClassName` or `inputClassName`. A `DestructiveConfirm` that a key opens through `open` starts on Cancel on a touch screen too.
