---
"@stll/ui": minor
"@stll/workspace-ui": minor
---

Add `TOOLBAR_ROW_TEXT` to `@stll/ui/layout-tokens`, the one type size of the breadcrumb and the view tabs, so view tabs read at the breadcrumb's size on phones too. On phones, only the view tab that carries an action menu keeps room for it; from `sm` up every tab still does. `WorkspaceViewTabFace` takes `actionSpace` and `WorkspaceViewSwitcherFace` takes `actionMenus` in place of `reserveActionSpace`.
