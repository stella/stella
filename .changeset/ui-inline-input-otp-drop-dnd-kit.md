---
"@stll/ui": minor
---

Replace the `input-otp` dependency in `@stll/ui/input-otp` with an internal accessible implementation, and remove the unused `@dnd-kit`-based sortable kanban helpers (`KanbanSortableBoard`, `useKanbanSortable`, `useKanbanSortableSensors`, `useKanbanDropTarget`, `getKanbanHorizontalEdge`, and the `sortable` prop on `KanbanVirtualCell`) in favor of the Pragmatic Drag and Drop helpers (`registerKanbanCardDrag`, `registerKanbanBoardAutoScroll`).
