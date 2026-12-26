import { useRef, useState } from "react";

import { Result } from "better-result";

import { useLatestCallback } from "@stll/ui/effects";

import type { DocxBrowserEditorActions } from "@/components/docx/use-docx-browser-editor-actions";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { getAnalytics } from "@/lib/analytics/provider";

type UseDocumentPageEditorOptions = {
  fieldId: string;
  /** Whether the page shows the editor, or has handed it to the side panel. */
  isShownHere: boolean;
  /** The editor closed on the page: the address stops asking for the edit. */
  onClosed: () => void;
  /** A version was saved on the page: the address moves on to its field. */
  onSaved: (savedFieldId: string) => void;
  /** Every saved version, also while the page is being left. */
  onSavedField: (savedFieldId: string) => void;
};

type DocumentAddress = { pathname: string; search: object };

const documentOf = ({ pathname, search }: DocumentAddress) => [
  pathname,
  "entity" in search ? search.entity : undefined,
  "field" in search ? search.field : undefined,
];

/**
 * Whether a navigation goes on from the document. The page stays for any
 * other change of its address: the editor closes on it, or the panes swap.
 */
const leavesDocument = (move: {
  current: DocumentAddress;
  next: DocumentAddress;
}): boolean => {
  const next = documentOf(move.next);
  return documentOf(move.current).some((part, index) => part !== next[index]);
};

/** The hosted editor as the document page has it: open or not, and settled
 *  before the person leaves the document. */
export const useDocumentPageEditor = ({
  fieldId,
  isShownHere,
  onClosed,
  onSaved,
  onSavedField,
}: UseDocumentPageEditorOptions) => {
  const [isEditorUnlocked, setIsUnlocked] = useState(false);
  const isUnlocked = isShownHere && isEditorUnlocked;
  const actionsRef = useRef<DocxBrowserEditorActions | null>(null);
  const isLeavingRef = useRef(false);
  const leaveBeforeNavigation = useLatestCallback(async () => {
    if (!isUnlocked) {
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

    isLeavingRef.current = true;
    const leaveResult = await Result.tryPromise(actions.leave);
    if (Result.isError(leaveResult)) {
      isLeavingRef.current = false;
      getAnalytics().captureError(leaveResult.error, {
        fingerprintKey: "useDocumentPageEditor:failure",
        scope: { type: "handler", handlerId: "useDocumentPageEditor:failure" },
      });
      return true;
    }
    isLeavingRef.current = leaveResult.value;
    return !leaveResult.value;
  });
  useUnsavedWork({
    surface: "document-docx-editor",
    guard: "decide-navigation",
    isDirty: isUnlocked,
    leavesWork: leavesDocument,
    // The side panel goes with the session too, so the editor is not handed
    // over to it. The page itself stays until the session has changed.
    onSessionChange: {
      type: "save",
      save: async () => (await actionsRef.current?.leave()) ?? false,
    },
    shouldBlockNavigation: leaveBeforeNavigation,
  });

  const handleClose = useLatestCallback(() => {
    setIsUnlocked(false);
    if (!isLeavingRef.current) {
      onClosed();
    }
  });
  const handleSaved = useLatestCallback((savedFieldId: string) => {
    setIsUnlocked(false);
    onSavedField(savedFieldId);
    if (!isLeavingRef.current) {
      onSaved(savedFieldId);
    }
  });
  const isLeaving = useLatestCallback(() => isLeavingRef.current);

  return {
    actionsRef,
    handleClose,
    handleSaved,
    isLeaving,
    isUnlocked,
    setIsUnlocked,
  };
};
