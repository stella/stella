---
"@stll/ui": minor
---

`@stll/ui/motion-theme.css` registers the shared easing curves (`--ease-out`, `--ease-in-out`, `--ease-spring`, `--ease-smooth`) once for both `@stll/ui/theme.css` and standalone Tailwind entries, and `@stll/ui/motion` exports `EASE_OUT_CURVE` for JS animation APIs.
