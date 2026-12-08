---
"@stll/ui": minor
---

`getLocaleWeekInfo` returns its own `LocaleWeekInfo` type (`firstDay` and `weekend`) instead of `Intl.WeekInfo`, and reads the locale API only when it exists.
