---
"@stll/ui": minor
---

`Form` takes `layout="sections"` for a form around a dialog's or sheet's header, panel and footer (no space between them, and the body shrinks so it scrolls), and `layout="inline"` wraps onto the next line when the width runs out. `Field` takes the `layout` (`stack`, `inline`) and `density` (`default`, `snug`) that `FieldFace` already had, from the same classes, and `FormFace` in `@stll/ui/control-face` draws a pending form's box from the form's own classes. `className` on `Form` and `Field` is a string that only places them. `formVariants` is no longer exported from `@stll/ui`, `@stll/ui/form` or `@stll/ui/components/form`.
