---
"@stll/ui": patch
---

`COMPOSER_TEXT_CLASS` sets the composer's text in 16px below the `sm` breakpoint, like every other field, so iOS no longer zooms the page when the composer takes focus. The composer placeholder stops at the text's end inset instead of running to the box's edge. In an iPhone browser tab, `--safe-area-bottom` is `0px`: the browser's toolbar already covers the home indicator.
