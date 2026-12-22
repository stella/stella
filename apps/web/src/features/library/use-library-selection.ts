import { type RefObject, useState } from "react";

import { readerBlockByAnchor } from "@stll/decision-reader/reader-landing";
import { useExternalSyncEffect } from "@stll/ui/effects";

import {
  type SelectionAnchor,
  selectionAnchorsFrom,
} from "@/components/legal-reader/annotations/selection-anchor";

type Passage = {
  anchors: SelectionAnchor[];
  rect: { top: number; left: number };
};
export type FloatingSelectionState = Passage & {
  mode: "selection" | "comment";
};

/** Focusing the note can collapse the DOM selection. Keep the original
 * passage until this note closes, even if a different passage is selected. */
export const useLibrarySelection = (
  articleRef: RefObject<HTMLElement | null>,
) => {
  const [selectionState, setSelectionState] =
    useState<FloatingSelectionState | null>(null);
  const composing = selectionState?.mode === "comment";
  useExternalSyncEffect(() => {
    if (composing) {
      return undefined;
    }
    const onSelectionChange = (next: Passage | null) => {
      setSelectionState((current) => {
        if (current?.mode === "comment") {
          return current;
        }
        return next === null ? null : { ...next, mode: "selection" };
      });
    };
    const handleSelectionChange = () => {
      const root = articleRef.current;
      const selection = window.getSelection();
      if (!root || !selection || selection.isCollapsed) {
        onSelectionChange(null);
        return;
      }
      const anchors = selectionAnchorsFrom(selection, root);
      if (anchors.length === 0) {
        onSelectionChange(null);
        return;
      }
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      onSelectionChange({
        anchors,
        rect: { top: rect.top, left: rect.left + rect.width / 2 },
      });
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, [articleRef, composing]);
  return {
    selectionState,
    jumpToBlock: (anchorId: string) => {
      const article = articleRef.current;
      if (article) {
        readerBlockByAnchor(article, anchorId)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      }
    },
    compose: () => {
      setSelectionState((current) =>
        current === null
          ? null
          : { mode: "comment", anchors: current.anchors, rect: current.rect },
      );
      window.getSelection()?.removeAllRanges();
    },
    resetSelection: () => setSelectionState(null),
    dismissSelection: () => {
      if (selectionState?.mode === "selection") {
        window.getSelection()?.removeAllRanges();
      }
      setSelectionState((current) =>
        current === selectionState ? null : current,
      );
    },
  };
};
