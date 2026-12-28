import { useRef } from "react";
import type { RefObject } from "react";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { isPageEscape } from "@/components/page-escape";
import {
  isInSelectionToolbar,
  selectionToolbarHasOpenMenu,
} from "@/components/selection-toolbar.logic";

export type SelectionToolbarSurfaces = {
  barRef: RefObject<HTMLDivElement | null>;
  attachBar: (node: HTMLDivElement | null) => void;
  /** Whether an event landed on the bar or in a menu opened from it. */
  owns: (event: Event) => boolean;
  /** Whether this Escape is for the bar over `root`: one pressed with a menu
   *  open closes the menu, one with a dialog open the dialog, and the next one
   *  the bar. */
  isDismissedBy: (event: KeyboardEvent, root: Element) => boolean;
};

/**
 * What counts as the bar over selected words: the bar itself and every menu
 * it has open, wherever that menu is portalled. A host asks here instead of
 * naming its menus, so a menu added to a bar is covered without the host.
 */
export const useSelectionToolbarSurfaces = (
  doc: Document | null,
): SelectionToolbarSurfaces => {
  const barRef = useRef<HTMLDivElement | null>(null);
  const menuEscapeRef = useRef<KeyboardEvent | null>(null);

  // Read on the way down: by the time the key reaches a host's own listener
  // the menu may have closed on it already.
  useExternalSyncEffect(() => {
    if (doc === null) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      menuEscapeRef.current =
        event.key === "Escape" && selectionToolbarHasOpenMenu(barRef.current)
          ? event
          : null;
    };
    doc.addEventListener("keydown", onKeyDown, true);
    return () => doc.removeEventListener("keydown", onKeyDown, true);
  }, [doc]);

  return {
    barRef,
    attachBar: (node) => {
      barRef.current = node;
    },
    owns: ({ target }) => isInSelectionToolbar(barRef.current, target),
    isDismissedBy: (event, root) =>
      isPageEscape(event, root) && menuEscapeRef.current !== event,
  };
};
