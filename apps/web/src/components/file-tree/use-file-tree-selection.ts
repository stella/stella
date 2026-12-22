import { useRef, useState } from "react";

import {
  applySelectionGesture,
  SELECTION_GESTURE,
  selectionGestureForModifiers,
} from "@/lib/workspaces/multi-selection.logic";

export const useFileTreeSelection = (orderedIds: readonly string[]) => {
  const [selectedIds, setSelectedIds] = useState(new Set<string>());
  const anchorIdRef = useRef<string | null>(null);
  const clearSelection = () => {
    setSelectedIds(new Set());
    anchorIdRef.current = null;
  };

  /** Drop every other row, such as those a collapse hides. */
  const keepOnly = (ids: readonly string[]) => {
    const kept = new Set(ids);
    setSelectedIds(
      (current) => new Set([...current].filter((id) => kept.has(id))),
    );
    if (anchorIdRef.current !== null && !kept.has(anchorIdRef.current)) {
      anchorIdRef.current = null;
    }
  };

  const onSelect = (id: string, mods: { meta: boolean; shift: boolean }) => {
    const next = applySelectionGesture({
      selection: { selectedIds, anchorId: anchorIdRef.current },
      gesture: selectionGestureForModifiers(
        mods,
        SELECTION_GESTURE.exclusiveToggle,
      ),
      id,
      orderedIds,
    });
    anchorIdRef.current = next.anchorId;
    setSelectedIds(new Set(next.selectedIds));
  };

  return {
    selectedIds,
    clearSelection,
    keepOnly,
    onSelect,
    selectAll: (ids = new Set(orderedIds)) => setSelectedIds(ids),
  };
};
