import { useRef } from "react";
import type { RefObject } from "react";

import type { DocxEditorRef } from "@stll/folio-react";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useActiveDocxStore } from "@/components/ai-suggestions/active-docx-store";
import type { ActiveDocxRegistrationToken } from "@/components/ai-suggestions/active-docx-store";

import type { DocxEditModeResult } from "./docx-browser-editor.logic";
import { useDocxDownloadSource } from "./use-docx-download-source";
import type { UseDocxDownloadSourceOptions } from "./use-docx-download-source";

type UseActiveDocxRegistrationOptions = UseDocxDownloadSourceOptions & {
  editorRef: RefObject<DocxEditorRef | null>;
  entityId: string;
  canEdit: boolean;
  requestEditMode: () => Promise<DocxEditModeResult>;
};

/**
 * Publishes the editor handles to the active-DOCX registry so the
 * inspector's Suggestions facet can apply AI edits without needing to reach
 * into the editor's tree.
 */
export const useActiveDocxRegistration = ({
  editorRef,
  entityId,
  fieldId,
  canEdit,
  requestEditMode,
  ...download
}: UseActiveDocxRegistrationOptions) => {
  const readDownload = useDocxDownloadSource({ fieldId, ...download });
  // Capture the token returned by `registerEditor` and pass it back to
  // `unregisterEditor` so a fast remount overlap (instance A
  // unmounts AFTER instance B has already registered) doesn't
  // delete B's slot.
  const tokenRef = useRef<ActiveDocxRegistrationToken | null>(null);
  // `canEdit` is intentionally NOT in deps: this effect owns the
  // register/unregister lifecycle, and the next sync below propagates
  // lock-state changes via `updateEditable`. Including it here would
  // tear down + re-create the registration on every toggle,
  // invalidating the token contract documented above.
  const registerActiveEditor = useLatestCallback(() => {
    const token = useActiveDocxStore
      .getState()
      .registerEditor(entityId, fieldId, {
        editorRef,
        readDownload,
        requestEditMode,
        editable: canEdit,
      });
    tokenRef.current = token;
    return () => {
      useActiveDocxStore.getState().unregisterEditor(entityId, fieldId, token);
      if (tokenRef.current === token) {
        tokenRef.current = null;
      }
    };
  });
  useExternalSyncEffect(registerActiveEditor, [
    entityId,
    fieldId,
    requestEditMode,
    registerActiveEditor,
  ]);

  useExternalSyncEffect(() => {
    const token = tokenRef.current;
    if (token === null) {
      return;
    }
    useActiveDocxStore
      .getState()
      .updateEditable(entityId, fieldId, canEdit, token);
  }, [entityId, fieldId, canEdit]);
};
