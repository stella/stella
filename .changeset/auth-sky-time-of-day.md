---
"@stll/ui": minor
---

The sign-in tint `--auth-gradient-end` follows the local time of day when the root carries `data-sky` (`dawn`, `golden` or `dusk`); without it the daytime tint shows. The new `@stll/ui/auth-sky.logic` entry exports the phases, the local hour each starts at and `authSkyPhaseAt(hour)`.
