import { useState } from "react";

import type { Plugin } from "@tiptap/pm/state";

import { useLayoutSyncEffect } from "@stll/ui/effects";

import { createDraftHistoryFollower } from "./docx-draft-suggestions";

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

/** Editor props, with `basePlugins`, that tie its undo history to the open edit session. */
export const useDraftHistory = (
  basePlugins: readonly Plugin[],
  sessionId: string | null,
) => {
  const [{ editorProps, follow }] = useState(() =>
    createSessionHistory(basePlugins),
  );
  useLayoutSyncEffect(() => {
    follow(sessionId);
  }, [follow, sessionId]);
  return editorProps;
};
