import { useCallback, useRef } from "react";
import type { RefObject } from "react";

import { useTranslations } from "use-intl";

import type { DocxCompatibility } from "@stll/folio-react";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { useLockedEditAttemptStore } from "@/components/inspector/locked-edit-attempt";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";

import {
  editSessionErrorDescriptionKey,
  getDocxEditAccess,
  getDocxEditBlockReason,
} from "./docx-browser-editor.logic";
import type {
  DocxDocumentLoad,
  DocxEditModeResult,
  DocxPreviewFile,
} from "./docx-browser-editor.logic";
import type { DocxBrowserCollaboration } from "./use-docx-browser-collaboration";
import type { EditSession } from "./use-edit-session";
import type { EditSessionState } from "./use-edit-session.logic";
import { useEditableDocument } from "./use-editable-document";
import type { AwaitedDocxEditor } from "./use-editable-document";

type UseDocxEditOpeningOptions = {
  canUnlock: boolean;
  collaboration: Pick<
    DocxBrowserCollaboration,
    | "canEditCollaboratively"
    | "collaborationEnabled"
    | "isCollaborativeEditing"
    | "requestCollaboration"
  >;
  compatibility: Pick<DocxCompatibility, "canSafelyEdit"> | null;
  documentLoad: DocxDocumentLoad;
  editorRef: RefObject<AwaitedDocxEditor | null>;
  editSession: Pick<EditSession, "open" | "resetError" | "state">;
  fieldId: string;
  isEditing: boolean;
  isOlderVersion: boolean;
  onClose: () => void;
  /** Set while an edit request waits for the compatibility probe. */
  pendingEditRequestRef: RefObject<boolean>;
  previewFile: DocxPreviewFile | null;
};

/**
 * Decides when the editor enters edit mode: explicit requests, the unlock
 * gestures on the read-only surface, and the automatic open of a direct
 * editor. Each open is attempted once until the editor leaves edit mode.
 */
export const useDocxEditOpening = ({
  canUnlock,
  collaboration,
  compatibility,
  documentLoad,
  editorRef,
  editSession,
  fieldId,
  isEditing,
  isOlderVersion,
  onClose,
  pendingEditRequestRef,
  previewFile,
}: UseDocxEditOpeningOptions) => {
  const { collaborationEnabled, isCollaborativeEditing, requestCollaboration } =
    collaboration;
  const { open, resetError, state } = editSession;
  const didOpenRef = useRef(false);
  const errorToastShownRef = useRef(false);
  const access = getDocxEditAccess({ collaboration, documentLoad, state });
  const isUnlocked = access.type === "editing";
  // The open session's document is not on screen yet, so the editor is locked.
  const isLoading = access.type === "loading";
  const waitUntilEditable = useEditableDocument({ access, editorRef, fieldId });
  const openSession = useLatestCallback(async () => {
    didOpenRef.current = true;
    errorToastShownRef.current = false;
    return await open();
  });

  // A request that fails re-arms the next one itself; the automatic open stays
  // spent until the editor leaves edit mode.
  const openOnRequest = useLatestCallback(async () => {
    const opened = await openSession();
    if (!opened) {
      didOpenRef.current = false;
    }
    return opened;
  });

  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const abandonUnsafeEditAttempt = useCallback(() => {
    // Editing is blocked because Folio can't safely rewrite this DOCX. The
    // block is surfaced quietly on the composer's edit-mode control (a "View
    // only" chip, driven by `docxEditSafety`) instead of a disruptive toast on
    // every attempt; just abandon the attempt and stay in view mode.
    onClose();
  }, [onClose]);

  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const requestEditMode = useCallback(async (): Promise<DocxEditModeResult> => {
    if (access.type !== "closed") {
      return await waitUntilEditable();
    }

    if (!canUnlock) {
      return {
        type: "blocked",
        reason: isOlderVersion ? "olderVersion" : "readOnly",
      };
    }

    const blockReason = getDocxEditBlockReason({
      canSafelyEdit: compatibility?.canSafelyEdit,
    });
    if (blockReason === "pendingCompatibility") {
      // Don't bother the user with a "still verifying…" toast just
      // because they clicked the doc while the safety probe is in
      // flight. Queue the request via the inspector's pending-edit
      // slot; `use-docx-tab-edit-session` re-runs once
      // `canSafelyEdit` resolves and silently enters edit mode then.
      pendingEditRequestRef.current = true;
      useInspectorCommandStore.getState().requestDocxEdit(fieldId);
      return { type: "blocked", reason: "pendingCompatibility" };
    }

    if (blockReason === "unsafe") {
      abandonUnsafeEditAttempt();
      return { type: "blocked", reason: "unsafe" };
    }

    if (previewFile === null || state.status !== "idle" || didOpenRef.current) {
      return { type: "blocked", reason: "opening" };
    }

    if (collaborationEnabled) {
      requestCollaboration();
      return { type: "blocked", reason: "collaboration" };
    }

    return await waitUntilEditable(openOnRequest);
  }, [
    access.type,
    isOlderVersion,
    compatibility?.canSafelyEdit,
    canUnlock,
    collaborationEnabled,
    fieldId,
    openOnRequest,
    pendingEditRequestRef,
    previewFile,
    requestCollaboration,
    abandonUnsafeEditAttempt,
    state.status,
    waitUntilEditable,
  ]);

  // Taking the session back from the tab that took it: the same open call,
  // which rotates the session token away from that tab in turn.
  const reportLockedAttempt = useLockedEditAttemptStore((s) => s.report);
  const reopenReleasedSession = () => {
    if (!canUnlock) {
      return;
    }
    detached(openSession(), "docx-browser-editor.reopen-released-session");
  };

  useExternalSyncEffect(() => {
    if (!pendingEditRequestRef.current) {
      return;
    }
    if (
      compatibility === null ||
      previewFile === null ||
      state.status !== "idle"
    ) {
      return;
    }

    pendingEditRequestRef.current = false;
    detached(requestEditMode(), "docx-browser-editor.request-edit-mode");
  }, [
    compatibility,
    pendingEditRequestRef,
    previewFile,
    requestEditMode,
    state.status,
  ]);

  // Auto-open when this component is used as a direct editor, or when the
  // preview is explicitly unlocked from the shell toolbar.
  useExternalSyncEffect(() => {
    if (
      !canUnlock ||
      !isEditing ||
      previewFile === null ||
      didOpenRef.current
    ) {
      return;
    }
    if (compatibility === null || state.status !== "idle") {
      return;
    }
    if (
      getDocxEditBlockReason({ canSafelyEdit: compatibility.canSafelyEdit }) ===
      "unsafe"
    ) {
      abandonUnsafeEditAttempt();
      return;
    }
    if (collaborationEnabled) {
      return;
    }
    detached(openSession(), "docx-browser-editor.open");
  }, [
    canUnlock,
    compatibility,
    collaborationEnabled,
    isEditing,
    openSession,
    previewFile,
    abandonUnsafeEditAttempt,
    state.status,
  ]);

  useExternalSyncEffect(() => {
    // A locked preview can fail before the shell ever enters edit mode.
    // Re-arm the next explicit unlock when error recovery returns it to idle.
    if (!isEditing && state.status === "idle") {
      didOpenRef.current = false;
    }
  }, [isEditing, state.status]);

  useDocxOpenErrorToast({ errorToastShownRef, onClose, resetError, state });

  const handleUnlock = () => {
    if (!canUnlock) {
      return;
    }

    const blockReason = getDocxEditBlockReason({
      canSafelyEdit: compatibility?.canSafelyEdit,
    });
    if (blockReason === "pendingCompatibility") {
      // Queue silently — see requestEditMode for rationale.
      pendingEditRequestRef.current = true;
      useInspectorCommandStore.getState().requestDocxEdit(fieldId);
      return;
    }

    if (blockReason === "unsafe") {
      abandonUnsafeEditAttempt();
      return;
    }
    if (collaborationEnabled) {
      requestCollaboration();
      return;
    }
    if (
      previewFile !== null &&
      state.status === "idle" &&
      !didOpenRef.current
    ) {
      detached(openOnRequest(), "docx-browser-editor.open");
    }
  };

  const handleLockedEditAttempt = () => {
    if (isOlderVersion) {
      reportLockedAttempt(fieldId);
      return;
    }
    if (!isUnlocked) {
      handleUnlock();
    }
  };

  return {
    didOpenRef,
    handleLockedEditAttempt,
    // A room opens in an editor of its own, which says itself that it loads.
    isLoadingDraft: isLoading && !isCollaborativeEditing,
    isUnlocked,
    reopenReleasedSession,
    requestEditMode,
    showsEditTools: isUnlocked || isLoading,
  };
};

type UseDocxOpenErrorToastOptions = {
  /** Set once the failure of the current open attempt was reported. */
  errorToastShownRef: RefObject<boolean>;
  onClose: () => void;
  resetError: () => void;
  state: EditSessionState;
};

/** Reports a failed open once, then closes the editor and clears the error. */
const useDocxOpenErrorToast = ({
  errorToastShownRef,
  onClose,
  resetError,
  state,
}: UseDocxOpenErrorToastOptions) => {
  const t = useTranslations();

  useExternalSyncEffect(() => {
    if (
      state.status !== "error" ||
      (state.source !== "open" && state.source !== "download") ||
      errorToastShownRef.current
    ) {
      return;
    }

    errorToastShownRef.current = true;
    notifyUserProblem("docx-open", t("folio.editOpenFailedTitle"), {
      description: t(editSessionErrorDescriptionKey(state.reason)),
    });
    onClose();
    resetError();
  }, [errorToastShownRef, onClose, resetError, state, t]);
};
