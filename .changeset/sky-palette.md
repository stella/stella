---
"@stll/ui": minor
"@stll/workspace-ui": minor
---

One palette, the sky palette, replaces the Nord and Flexoki themes: eight colours in light and dark, each with a tint, soft, main and text step. `ColorPicker` offers those and gray, without a free colour field; `HexColorPicker` is gone. The options of a list can also be red, amber or green, which are the status colours (`OPTION_PRESETS`, `optionColors`). `paletteColorOf` says which palette colour an older name paints.

Removed from `@stll/ui`: the entrypoints `./hex-color-picker` and `./components/hex-color-picker` with `HexColorPicker`, `HexColorPickerLabels` and `HexColorPickerProps`; the exports `./color-picker#ColorPickerLabels`, `./components/color-picker#ColorPickerLabels`, `./color-picker#DefaultColorName` and `./components/color-picker#DefaultColorName` (use `PresetColorName`).
