import type { RefObject } from "react";

import type { DocxEditorRef } from "@stll/folio-react";

import { useDocxBrowserEditorActions } from "./use-docx-browser-editor-actions";
import { useDocxSessionEvents } from "./use-docx-session-events";
import { useDocxSessionFinish } from "./use-docx-session-finish";
import type { UseDocxSessionFinishOptions } from "./use-docx-session-finish";

type ActionsOptions = Parameters<typeof useDocxBrowserEditorActions>[0];

type UseDocxSessionEndingOptions = Omit<
  UseDocxSessionFinishOptions,
  | "editSession"
  | "editorRef"
  | "entityId"
  | "fieldId"
  | "finishAfterCheckpoints"
  | "onClose"
> & {
  autosave: Pick<UseDocxSessionFinishOptions, "finishAfterCheckpoints"> &
    Pick<ActionsOptions, "flushPendingChanges">;
  editSession: UseDocxSessionFinishOptions["editSession"] &
    ActionsOptions["editSession"] &
    Parameters<typeof useDocxSessionEvents>[0];
  editorRef: RefObject<DocxEditorRef | null>;
  /** The editor's own props: which document it shows and who may act on it. */
  host: Pick<UseDocxSessionFinishOptions, "entityId" | "fieldId" | "onClose"> &
    Partial<
      Pick<ActionsOptions, "actionsKey" | "actionsMapRef" | "actionsRef">
    > &
    Pick<ActionsOptions, "hostActionsRef">;
  requestEditMode: ActionsOptions["requestEditMode"];
};

/** Every way a session ends: by the host, by the reader, or by the server. */
export const useDocxSessionEnding = ({
  autosave,
  host,
  requestEditMode,
  ...session
}: UseDocxSessionEndingOptions) => {
  const { collaboration, editSession, editorRef } = session;
  const { handleFinalize } = useDocxSessionFinish({
    ...session,
    entityId: host.entityId,
    fieldId: host.fieldId,
    finishAfterCheckpoints: autosave.finishAfterCheckpoints,
    onClose: host.onClose,
  });

  useDocxSessionEvents(editSession, handleFinalize);
  useDocxBrowserEditorActions({
    hostActionsRef: host.hostActionsRef,
    actionsKey: host.actionsKey,
    actionsMapRef: host.actionsMapRef,
    actionsRef: host.actionsRef,
    editSession,
    editorRef,
    flushPendingChanges: autosave.flushPendingChanges,
    handleFinalize,
    isCollaborativeEditing: collaboration.isCollaborativeEditing,
    requestEditMode,
  });

  return handleFinalize;
};
