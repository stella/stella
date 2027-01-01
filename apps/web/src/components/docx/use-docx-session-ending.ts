import type { RefObject } from "react";

import type { DocxEditorRef } from "@stll/folio-react";

import { useDocxBrowserEditorActions } from "./use-docx-browser-editor-actions";
import { useDocxSessionEvents } from "./use-docx-session-events";
import { useDocxSessionLeave } from "./use-docx-session-leave";

type LeaveOptions = Parameters<typeof useDocxSessionLeave>[0];
type ActionsOptions = Parameters<typeof useDocxBrowserEditorActions>[0];

type UseDocxSessionEndingOptions = Omit<
  LeaveOptions,
  | "editSession"
  | "editorRef"
  | "entityId"
  | "fieldId"
  | "finishAfterCheckpoints"
  | "onClose"
  | "surface"
  | "workspaceId"
> & {
  autosave: Pick<LeaveOptions, "finishAfterCheckpoints"> &
    Pick<ActionsOptions, "flushPendingChanges">;
  editSession: LeaveOptions["editSession"] &
    ActionsOptions["editSession"] &
    Parameters<typeof useDocxSessionEvents>[0];
  editorRef: RefObject<DocxEditorRef | null>;
  /** The editor's own props: which document it shows and who may act on it. */
  host: Pick<
    LeaveOptions,
    "entityId" | "fieldId" | "onClose" | "surface" | "workspaceId"
  > &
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
  const { handleFinalize, ...leaving } = useDocxSessionLeave({
    ...session,
    entityId: host.entityId,
    fieldId: host.fieldId,
    finishAfterCheckpoints: autosave.finishAfterCheckpoints,
    onClose: host.onClose,
    surface: host.surface,
    workspaceId: host.workspaceId,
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

  return { handleFinalize, ...leaving };
};
