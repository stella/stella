---
"@stll/ui": minor
---

`Button` takes `pressableWhenDisabled`: a disabled button with a `disabledReason` (or a tooltip) still reads as unavailable, with the reason as its tooltip and accessible description, but its pointer and key handlers run, for a control whose press is the way out of its disabled state. A loading button never takes presses.
