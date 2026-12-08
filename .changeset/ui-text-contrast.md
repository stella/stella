---
"@stll/ui": patch
"@stll/workspace-ui": patch
---

Secondary text reaches 4.5:1 contrast in every palette. Text no longer uses the `foreground-subtle` or `foreground-disabled` attenuations outside disabled states, and the theme's muted text colours are adjusted where they fell short on cards, sidebars and hover surfaces (foreground-muted is 62% of the foreground by default and 78% in the light and dark Nord palettes, whose ladder is respaced; muted-foreground changes in the default dark, Flexoki and Nord palettes). A selected date-picker day outside the allowed range stays legible.
