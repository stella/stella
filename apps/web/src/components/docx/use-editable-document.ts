import { useRef } from "react";
import type { RefObject } from "react";

import { sleep } from "@stll/concurrency/sleep";
import type { DocxEditorRef } from "@stll/folio-react";
import { useLatestCallback, useLayoutSyncEffect } from "@stll/ui/effects";

import type { DocxEditModeResult } from "./docx-browser-editor.logic";
import type { EditSessionState } from "./use-edit-session.logic";

const EDITABLE_POLL_MS = 16;
/** A long draft takes seconds to parse on a slow machine. */
const EDITABLE_WAIT_MS = 30_000;

type UseEditableDocumentOptions = {
  editorRef: RefObject<Pick<
    DocxEditorRef,
    "ensureEditorView" | "getEditor" | "getReadOnlyReason"
  > | null>;
  fieldId: string;
  isUnlocked: boolean;
  sessionStatus: EditSessionState["status"];
};

/** Tells when the editor on screen takes edits, or why it will not. */
export const useEditableDocument = ({
  editorRef,
  fieldId,
  isUnlocked,
  sessionStatus,
}: UseEditableDocumentOptions) => {
  // Read across awaits, as the editor last rendered.
  const shownRef = useRef({ fieldId, isUnlocked, sessionStatus });
  // Whether the session waited for has been open. One that was and is not any
  // more has ended, however short it was.
  const wasOpenRef = useRef(false);
  useLayoutSyncEffect(() => {
    shownRef.current = { fieldId, isUnlocked, sessionStatus };
    wasOpenRef.current ||= sessionStatus === "editing";
  }, [fieldId, isUnlocked, sessionStatus]);

  /** `null` while the editor may still come to take edits. */
  const readOutcome = (): DocxEditModeResult | null => {
    const editor = editorRef.current;
    if (editor === null) {
      return { type: "blocked", reason: "opening" };
    }
    if (!shownRef.current.isUnlocked) {
      return null;
    }
    const reason = editor.getReadOnlyReason();
    if (reason === "review-display-mode") {
      return { type: "blocked", reason: "reviewView" };
    }
    // The editor holds no session to read before its view is up.
    editor.ensureEditorView({ focus: false });
    const version = editor.getEditor()?.getCanonicalCommittedVersion() ?? null;
    return reason === null && version !== null ? { type: "editing" } : null;
  };

  /**
   * Waits for the open session, or for the one `open` starts. What happens to
   * the document and the session while it opens counts as well.
   */
  return useLatestCallback(
    async (open?: () => Promise<boolean>): Promise<DocxEditModeResult> => {
      const asked = shownRef.current.fieldId;
      if (open !== undefined) {
        wasOpenRef.current = false;
        if (!(await open())) {
          return { type: "blocked", reason: "opening" };
        }
      }
      const deadline = performance.now() + EDITABLE_WAIT_MS;
      for (;;) {
        const shown = shownRef.current;
        if (shown.sessionStatus === "released") {
          return { type: "blocked", reason: "released" };
        }
        // Another document, or a session that ended, never comes to it.
        if (
          shown.fieldId !== asked ||
          (wasOpenRef.current && shown.sessionStatus !== "editing") ||
          performance.now() > deadline
        ) {
          return { type: "blocked", reason: "opening" };
        }
        const outcome = readOutcome();
        if (outcome !== null) {
          return outcome;
        }
        // The editor takes the session over in a later render.
        await sleep(EDITABLE_POLL_MS);
      }
    },
  );
};
