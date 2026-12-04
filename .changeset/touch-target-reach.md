---
"@stll/ui": minor
---

Give every control one coarse-pointer touch reach, at most 2px past its box on every side, from the new `@stll/ui/touch-target` export (`TOUCH_TARGET_CLASS`, `TOUCH_TARGET_REACH_PX`), so a control's touch area never covers a neighbouring control. `BUTTON_BASE_CLASS`, `FIELD_TRIGGER_CLASS_NAME` and `KANBAN_CHROME_TOGGLE_COARSE_TARGET_CLASS` now compose it, and plain buttons draw it too. An `icon-2xs` button is drawn at 24px under a coarse pointer. `@stll/ui/tap-targets` gives browser tests `findTapCollisions` and `expectDisjointTapTargets`.
