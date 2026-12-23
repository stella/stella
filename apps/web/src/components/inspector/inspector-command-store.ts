import { create } from "zustand";

import { createInspectorCommandSlice } from "@/components/inspector/inspector-command-slice";
import type { InspectorCommandStore } from "@/components/inspector/inspector-store-types";
import { watchMovingOn } from "@/components/inspector/watch-moving-on";

export const useInspectorCommandStore = create<InspectorCommandStore>()((set) =>
  createInspectorCommandSlice(set),
);

// However a request for the caret was made, the person can end it by moving
// on before the composer is there to take it.
let stopWatching: (() => void) | undefined;
useInspectorCommandStore.subscribe(({ pendingComposerFocus }, previous) => {
  if (pendingComposerFocus === previous.pendingComposerFocus) {
    return;
  }
  stopWatching?.();
  stopWatching = undefined;
  if (pendingComposerFocus !== null && typeof document !== "undefined") {
    const { sequence } = pendingComposerFocus;
    stopWatching = watchMovingOn(() => {
      useInspectorCommandStore.getState().clearComposerFocus(sequence);
    });
  }
});
