---
"@stll/ui": patch
---

Modal backdrops (dialog, alert dialog, sheet and command dialog) cover the page under iOS Safari's translucent toolbars: on iOS WebKit they are `absolute` against the body, which the theme now makes `position: relative`. A textarea's border grows with a long placeholder in WebKit, its wrapper being an inline grid rather than an inline flex box. Pressing a composer's action button or a status-row button while typing keeps the text focused, so a phone's keyboard stays up; buttons that open a menu or another popup still take the focus.
