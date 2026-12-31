import { useRef, useState } from "react";

import { useRouter } from "@tanstack/react-router";
import { panic, Result } from "better-result";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useIsDocxFinishingOnPage } from "@/components/docx/docx-document-status-store";
import {
  DOCX_EDITOR_SLOT,
  docxEditorSlotForPane,
} from "@/components/docx/docx-editor-host.logic";
import type { DocxBrowserEditorActions } from "@/components/docx/use-docx-browser-editor-actions";
import {
  DOCUMENT_PANE,
  DOCUMENT_PANE_SEARCH_VALUES,
} from "@/components/inspector/document-pane";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { getAnalytics } from "@/lib/analytics/provider";

type UseDocumentPageEditorOptions = {
  fieldId: string;
  hostKey: string;
  /** The editor closed on the page: the address stops asking for the edit,
   *  in place of the entry a navigation has just made for it. */
  onClosed: (address: { replace: boolean }) => void;
  /** A version was saved on the page: the address moves on to its field. */
  onSaved: (savedFieldId: string) => void;
  /** Every saved version, also while the page is being left. */
  onSavedField: (savedFieldId: string) => void;
};

/** How an edit ended, as far as the page's address is concerned. */
type EndedEdit = { type: "closed" } | { type: "saved"; fieldId: string };

type DocumentAddress = { pathname: string; search: object };

type DocumentMove = { current: DocumentAddress; next: DocumentAddress };

const documentOf = ({ pathname, search }: DocumentAddress) => [
  pathname,
  "entity" in search ? search.entity : undefined,
  "field" in search ? search.field : undefined,
];

const staysOnDocument = ({ current, next }: DocumentMove): boolean => {
  const nextDocument = documentOf(next);
  return documentOf(current).every(
    (part, index) => part === nextDocument[index],
  );
};

const hasEditorOnPage = ({ search }: DocumentAddress): boolean => {
  const asked = "pane" in search ? search.pane : undefined;
  const pane =
    DOCUMENT_PANE_SEARCH_VALUES.find((value) => value === asked) ??
    DOCUMENT_PANE.document;
  return docxEditorSlotForPane(pane) === DOCX_EDITOR_SLOT.main;
};

/**
 * Whether a navigation takes the editor off the page: it goes on from the
 * document, or to a pane that reads it elsewhere. Any other change of the
 * address leaves the editor where it is.
 */
const leavesEditor = (move: DocumentMove): boolean =>
  !staysOnDocument(move) ||
  (hasEditorOnPage(move.current) && !hasEditorOnPage(move.next));

/** The hosted editor as the document page has it: open or not, and settled
 *  before a navigation takes it off the page. */
export const useDocumentPageEditor = ({
  fieldId,
  hostKey,
  onClosed,
  onSaved,
  onSavedField,
}: UseDocumentPageEditorOptions) => {
  const router = useRouter();
  const [isUnlocked, setIsUnlocked] = useState(false);
  const isFinishing = useIsDocxFinishingOnPage(hostKey);
  const isHeldOpen = isUnlocked || isFinishing;
  const actionsRef = useRef<DocxBrowserEditorActions | null>(null);
  const isSettlingRef = useRef(false);
  const endedEditRef = useRef<EndedEdit | null>(null);

  // Read from the router, so it ends with the navigation however that ends:
  // the page may stay mounted, and another guard may stop it.
  const isLeaving = useLatestCallback(() => {
    const { resolvedLocation } = router.state;
    return (
      isSettlingRef.current ||
      (resolvedLocation !== undefined &&
        leavesEditor({
          current: resolvedLocation,
          next: router.latestLocation,
        }))
    );
  });

  const leaveBeforeNavigation = useLatestCallback(async () => {
    if (!isHeldOpen) {
      return false;
    }

    // Back to panel claims the same live editor before history navigation.
    // The host will finish it if the panel never mounts.
    const inspector = useInspectorTabsStore.getState();
    if (
      inspector.activeId === fieldId &&
      inspector.tabs.some(
        (tab) =>
          tab.type === "pdf" &&
          tab.id === fieldId &&
          tab.metadataLane === "closed",
      )
    ) {
      return false;
    }

    const actions = actionsRef.current;
    if (!actions) {
      return true;
    }

    isSettlingRef.current = true;
    const leaveResult = await Result.tryPromise(actions.leave);
    isSettlingRef.current = false;
    if (Result.isError(leaveResult)) {
      getAnalytics().captureError(leaveResult.error, {
        fingerprintKey: "useDocumentPageEditor:failure",
        scope: { type: "handler", handlerId: "useDocumentPageEditor:failure" },
      });
      return true;
    }
    return !leaveResult.value;
  });
  useUnsavedWork({
    surface: "document-docx-editor",
    guard: "decide-navigation",
    isDirty: isHeldOpen,
    leavesWork: leavesEditor,
    // The side panel goes with the session too, so the editor is not handed
    // over to it. The page itself stays until the session has changed.
    onSessionChange: {
      type: "save",
      save: async () => (await actionsRef.current?.leave()) ?? false,
    },
    shouldBlockNavigation: leaveBeforeNavigation,
  });

  const showInAddress = (ended: EndedEdit, address: { replace: boolean }) => {
    switch (ended.type) {
      case "closed":
        onClosed(address);
        return;
      case "saved":
        onSaved(ended.fieldId);
        return;
      default:
        ended satisfies never;
        panic(`Unhandled end of an edit: ${String(ended)}`);
    }
  };
  // An address changed now would take the place of the navigation under way.
  const endEdit = (end: EndedEdit) => {
    setIsUnlocked(false);
    // A version the address does not name yet outlasts a later close.
    const due = endedEditRef.current;
    const ended = end.type === "closed" && due?.type === "saved" ? due : end;
    if (isLeaving()) {
      endedEditRef.current = ended;
      return;
    }
    endedEditRef.current = null;
    showInAddress(ended, { replace: false });
  };
  const handleClose = useLatestCallback(() => endEdit({ type: "closed" }));
  const handleSaved = useLatestCallback((savedFieldId: string) => {
    onSavedField(savedFieldId);
    endEdit({ type: "saved", fieldId: savedFieldId });
  });

  const handleArrival = useLatestCallback(
    (from: DocumentAddress | undefined, to: DocumentAddress) => {
      const ended = endedEditRef.current;
      // An edit begun since then says itself how it ends.
      if (ended === null || isSettlingRef.current || isUnlocked) {
        return;
      }
      endedEditRef.current = null;
      if (from !== undefined && staysOnDocument({ current: from, next: to })) {
        showInAddress(ended, { replace: true });
      }
    },
  );
  useExternalSyncEffect(
    () =>
      router.subscribe("onResolved", ({ fromLocation, toLocation }) =>
        handleArrival(fromLocation, toLocation),
      ),
    [handleArrival, router],
  );

  return {
    actionsRef,
    handleClose,
    handleSaved,
    isLeaving,
    isUnlocked,
    setIsUnlocked,
  };
};
