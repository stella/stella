import { useState } from "react";
import type { RefObject } from "react";

import type { Plugin } from "@tiptap/pm/state";

import type { DocxEditorRef } from "@stll/folio-react";
import { useLayoutSyncEffect } from "@stll/ui/effects";

import {
  createDraftHistoryFollower,
  followOwnEdits,
} from "./docx-draft-suggestions";
import { activeEditSessionId } from "./use-edit-session.logic";
import type { EditSessionState } from "./use-edit-session.logic";

const createSessionHistory = (basePlugins: readonly Plugin[]) => {
  let sessionId: string | null = null;
  const { plugin, onCanonicalHistory } = createDraftHistoryFollower(
    () => sessionId,
  );
  return {
    // Folio keeps these plugins across documents; identity must stay stable.
    editorProps: { plugins: [...basePlugins, plugin], onCanonicalHistory },
    follow: (next: string | null) => {
      sessionId = next;
    },
  };
};

/**
 * Editor props, with `basePlugins`, that tie its undo history to the open edit
 * session. The session also counts what the person changes in that editor.
 */
export const useDraftHistory = (
  basePlugins: readonly Plugin[],
  state: EditSessionState,
  editorRef: RefObject<DocxEditorRef | null>,
) => {
  const sessionId = activeEditSessionId(state);
  const [{ editorProps, follow }] = useState(() =>
    createSessionHistory(basePlugins),
  );
  useLayoutSyncEffect(() => {
    follow(sessionId);
    return sessionId === null
      ? undefined
      : followOwnEdits(
          sessionId,
          () =>
            editorRef.current?.getEditor()?.getCanonicalCommittedVersion() ??
            null,
        );
  }, [editorRef, follow, sessionId]);
  return editorProps;
};
