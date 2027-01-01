import { useCallback, useImperativeHandle } from "react";
import type { RefObject } from "react";

import { panic } from "better-result";

import type { DocxEditorRef } from "@stll/folio-react";

import { detached } from "@/lib/detached";

import { getDocxLeaveAction } from "./docx-browser-editor.logic";
import type { DocxEditModeResult } from "./docx-browser-editor.logic";
import type { EditSession } from "./use-edit-session";

export type DocxBrowserEditorActions = {
  /** Whether the session ended; a failure was already shown and reported. */
  leave: () => Promise<boolean>;
  /** Whether the editor shows text the server does not have in the document. */
  holdsUnsavedWork: () => boolean;
  /**
   * Force-checkpoint any pending in-flight edits to the server,
   * bypassing the debounce. Call this before navigating away from
   * the editor (e.g. the sidepeek → full view handoff) so the
   * next mount of the same edit session downloads the user's
   * latest changes instead of an older snapshot. Resolves once
   * the checkpoint round-trip completes; rejects only on
   * unexpected errors (network failures are surfaced through the
   * autosave status).
   */
  flushPendingChanges: () => Promise<void>;
  print: () => void;
  unlock: () => void;
};

type UseDocxBrowserEditorActionsOptions = {
  actionsKey: string | undefined;
  actionsMapRef: RefObject<Map<string, DocxBrowserEditorActions>> | undefined;
  actionsRef: RefObject<DocxBrowserEditorActions | null> | undefined;
  hostActionsRef: RefObject<DocxBrowserEditorActions | null>;
  editSession: Pick<EditSession, "state" | "finalize"> & {
    record: Pick<EditSession["record"], "holdsUnsavedWork">;
  };
  editorRef: RefObject<DocxEditorRef | null>;
  flushPendingChanges: () => Promise<void>;
  handleFinalize: () => Promise<boolean>;
  isCollaborativeEditing: boolean;
  requestEditMode: () => Promise<DocxEditModeResult>;
};

/** The host keeps its own handle when a slot is reassigned to another file. */
export const useDocxBrowserEditorActions = ({
  actionsKey,
  actionsMapRef,
  actionsRef,
  hostActionsRef,
  editSession,
  editorRef,
  flushPendingChanges,
  handleFinalize,
  isCollaborativeEditing,
  requestEditMode,
}: UseDocxBrowserEditorActionsOptions) => {
  const { finalize: finalizeActiveSession, record, state } = editSession;

  const registerActions = (actions: DocxBrowserEditorActions | null) => {
    if (!actions) {
      return undefined;
    }
    const actionsMap = actionsMapRef?.current;
    if (actionsRef) {
      actionsRef.current = actions;
    }
    hostActionsRef.current = actions;
    if (actionsMap && actionsKey) {
      actionsMap.set(actionsKey, actions);
    }

    return () => {
      if (actionsRef?.current === actions) {
        actionsRef.current = null;
      }
      if (hostActionsRef.current === actions) {
        hostActionsRef.current = null;
      }
      if (actionsMap && actionsKey && actionsMap.get(actionsKey) === actions) {
        actionsMap.delete(actionsKey);
      }
    };
  };

  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const handleDesktopSessionExit = useCallback(async () => {
    switch (getDocxLeaveAction(state)) {
      case "allow":
        return true;
      case "block":
        return false;
      case "finalize":
        return await handleFinalize();
      case "retryFinalize":
        return (await finalizeActiveSession()) === true;
      default:
        return panic("Unsupported DOCX exit action");
    }
  }, [finalizeActiveSession, handleFinalize, state]);

  useImperativeHandle(
    registerActions,
    () => ({
      flushPendingChanges,
      holdsUnsavedWork: record.holdsUnsavedWork,
      leave: isCollaborativeEditing ? handleFinalize : handleDesktopSessionExit,
      print: () => {
        editorRef.current?.print();
      },
      unlock: () => {
        detached(requestEditMode(), "docx-browser-editor.request-edit-mode");
      },
    }),
    [
      editorRef,
      flushPendingChanges,
      handleDesktopSessionExit,
      handleFinalize,
      isCollaborativeEditing,
      record,
      requestEditMode,
    ],
  );
};
