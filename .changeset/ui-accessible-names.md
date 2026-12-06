---
"@stll/ui": minor
---

Primitives take their accessible names from the consumer instead of fixed English text. `ComboboxInput` requires `triggerLabel` while its trigger shows and `clearLabel` with `showClear`; `ComboboxChip` requires `removeLabel`; `SheetPopup` requires `closeLabel` unless `showCloseButton={false}`; `ToastProvider` requires `closeLabel`; `Pagination` and `Breadcrumb` require `aria-label`, and `PaginationPrevious` and `PaginationNext` require `label`. `ColorPicker`, `ColorPickerContent` and `HexColorPicker` take a `labels` object in place of `moreLabel`, a shown "no color" button takes `clearLabel`, `ColorPicker` requires `presets`, and `DEFAULT_PRESETS` entries carry a `name` for the consumer to label.
