---
"@stll/ui": minor
---

Dialogs, alert dialogs, sheets, toasts, popovers, tooltips and preview cards only scale or slide in and out when the reader has not asked for reduced motion; with `prefers-reduced-motion: reduce` they fade. A swiped toast still follows the gesture. The new `@stll/ui/overlay-motion` entry exports `OVERLAY_MOTION_CLASS_NAMES`, the one source of overlay enter and exit motion classes.
