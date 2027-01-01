---
"@stll/ui": minor
---

`ExternalLinkIcon` is removed from `@stll/ui/icons`. Choose by what the control does:

- It leaves the app (another website, another program, the system's settings): `LeavesAppMark` from `@stll/ui/leaves-app-mark`. It mirrors itself under RTL and fits wherever an icon is passed as a value.
- `LeavesAppIcon` in `@stll/ui/icons` is the bare arrow behind that mark, for a renderer that has to mirror it by its own means; `LEAVES_APP_DRAWING` from `@stll/ui/leaves-app-drawing` holds the view box and stroke it is drawn with.
- It opens a page of the app in a new browser tab: `NewTabIcon` from `@stll/ui/icons`, with "new tab" in the control's spoken name.
- It opens inside the app: an arrow through `DirectionalIcon`, `PanelRightIcon` for the side panel, or `Maximize2Icon` for the full view.
