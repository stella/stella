---
"@stll/ui": minor
---

Inline `ColorPickerContent` accepts `size="sm"` for compact swatches. To enable the colour field and hex input, pass translated labels and the last custom colour (`lastValue`, initially `null`) in `custom`. Use `custom.finalFocus` to return focus to an active editor. Existing callers keep their preset choices.
