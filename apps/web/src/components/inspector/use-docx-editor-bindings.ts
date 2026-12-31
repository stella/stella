import { useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";

import type { DocxCompatibility } from "@stll/folio-react";
import { useLatestCallback } from "@stll/ui/effects";

import type { DocxEditorSlotBindings } from "@/components/docx/docx-editor-host.logic";
import type { DocxReadingPosition } from "@/components/docx/docx-reading-position";
import type { DocxBrowserEditorActions } from "@/components/docx/use-docx-browser-editor-actions";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

type UseDocxEditorBindingsOptions = {
  docxActionsRef: RefObject<Map<string, DocxBrowserEditorActions>>;
  onError: (error: unknown) => void;
  setDocxCompatibilityByTab: Dispatch<
    SetStateAction<Map<string, DocxCompatibility>>
  >;
  setDocxPositionByTab: Dispatch<
    SetStateAction<Map<string, DocxReadingPosition>>
  >;
  setEditingDocxTabId: Dispatch<SetStateAction<string | null>>;
  setScaleOffsets: Dispatch<SetStateAction<Map<string, number>>>;
  tabId: string;
};

/**
 * What the hosted DOCX editor reports back to a file tab: its scroll position,
 * compatibility, collaboration state, and the field id a save produced.
 */
export const useDocxEditorBindings = ({
  docxActionsRef,
  onError,
  setDocxCompatibilityByTab,
  setDocxPositionByTab,
  setEditingDocxTabId,
  setScaleOffsets,
  tabId,
}: UseDocxEditorBindingsOptions) => {
  // The hosted editor has loaded its document (it reports compatibility once
  // parsed) or failed: what a restored viewer waits for before settling.
  const [isDocumentReady, setIsDocumentReady] = useState(false);

  const handleScrollTopChange = (scrollTop: DocxReadingPosition) => {
    setDocxPositionByTab((prev) => {
      if (prev.get(tabId) === scrollTop) {
        return prev;
      }
      const next = new Map(prev);
      next.set(tabId, scrollTop);
      return next;
    });
  };

  // The hosted editor lives above this panel, so what it reports back travels
  // through the claim. Stable for the tab's lifetime: a claim rewritten on
  // every render of the inspector would churn the host for nothing.
  const handleClose = useLatestCallback(() => {
    // Don't touch docxActionsRef here. The editor stays mounted across
    // error -> idle transitions; only its own cleanup should release the
    // slot, otherwise the next unlock finds no entry and silently no-ops.
    setEditingDocxTabId((current) => (current === tabId ? null : current));
  });
  const handleCompatibilityChange = useLatestCallback(
    (compatibility: DocxCompatibility) => {
      setIsDocumentReady(true);
      setDocxCompatibilityByTab((prev) => {
        if (prev.get(tabId) === compatibility) {
          return prev;
        }
        const next = new Map(prev);
        next.set(tabId, compatibility);
        return next;
      });
    },
  );
  const handleSaved = useLatestCallback((savedFieldId: string) => {
    handleClose();
    if (savedFieldId === tabId) {
      return;
    }
    setDocxPositionByTab((prev) => {
      const scrollTop = prev.get(tabId);
      if (scrollTop === undefined) {
        return prev;
      }
      const next = new Map(prev);
      next.set(savedFieldId, scrollTop);
      return next;
    });
    setScaleOffsets((prev) => {
      const savedScaleOffset = prev.get(tabId);
      if (savedScaleOffset === undefined) {
        return prev;
      }
      const next = new Map(prev);
      next.set(savedFieldId, savedScaleOffset);
      return next;
    });
    useInspectorTabsStore.getState().replaceFileFieldId(tabId, savedFieldId);
  });
  const handleScrollTop = useLatestCallback(handleScrollTopChange);
  const handleUnlockedChange = useLatestCallback((unlocked: boolean) => {
    if (unlocked) {
      setEditingDocxTabId(tabId);
    } else {
      handleClose();
    }
  });
  const handleError = useLatestCallback((error: unknown) => {
    setIsDocumentReady(true);
    onError(error);
  });
  const bindings = {
    actionsKey: tabId,
    actionsMapRef: docxActionsRef,
    onClose: handleClose,
    onUnlockedChange: handleUnlockedChange,
    onCompatibilityChange: handleCompatibilityChange,
    onError: handleError,
    onSaved: handleSaved,
    onScrollTopChange: handleScrollTop,
  } satisfies DocxEditorSlotBindings;

  return {
    bindings,
    handleScrollTopChange,
    isDocumentReady,
  };
};

export type DocxEditorBindings = ReturnType<typeof useDocxEditorBindings>;
