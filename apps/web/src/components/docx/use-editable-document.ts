import { useRef } from "react";
import type { RefObject } from "react";

import { panic } from "better-result";

import { sleep } from "@stll/concurrency/sleep";
import type { DocxEditorRef } from "@stll/folio-react";
import { useLatestCallback, useLayoutSyncEffect } from "@stll/ui/effects";

import type {
  DocxEditAccess,
  DocxEditModeResult,
} from "./docx-browser-editor.logic";

const EDITABLE_POLL_MS = 16;
/** A long draft takes seconds to parse on a slow machine. */
const EDITABLE_WAIT_MS = 30_000;

/** What the wait reads of the editor. */
export type AwaitedDocxEditor = Pick<
  DocxEditorRef,
  "ensureEditorView" | "getReadOnlyReason"
> & {
  getEditor: () => {
    getCanonicalCommittedVersion: () => string | null;
    getView: () => { editable: boolean } | null;
  } | null;
};

type UseEditableDocumentOptions = {
  access: DocxEditAccess;
  editorRef: RefObject<AwaitedDocxEditor | null>;
  fieldId: string;
};

const NOT_YET: DocxEditModeResult = { type: "blocked", reason: "opening" };

/** Tells when the editor on screen takes edits, or why it will not. */
export const useEditableDocument = ({
  access,
  editorRef,
  fieldId,
}: UseEditableDocumentOptions) => {
  // Read across awaits, as the editor last rendered.
  const shownRef = useRef({ access, fieldId });
  // Whether the session waited for has been open. One that was and is not any
  // more has ended, however short it was.
  const wasOpenRef = useRef(false);
  useLayoutSyncEffect(() => {
    shownRef.current = { access, fieldId };
    wasOpenRef.current ||=
      access.type === "editing" || access.type === "loading";
  }, [access, fieldId]);

  /** `null` while the editor may still come to take edits. */
  const readEditor = (editor: AwaitedDocxEditor): DocxEditModeResult | null => {
    const reason = editor.getReadOnlyReason();
    if (reason === "review-display-mode") {
      return { type: "blocked", reason: "reviewView" };
    }
    // The editor holds no session to read before its view is up.
    editor.ensureEditorView({ focus: false });
    const session = editor.getEditor();
    const isOpen = (session?.getCanonicalCommittedVersion() ?? null) !== null;
    // A shared document gives no reason while it joins its room; its view
    // takes no edits until it has.
    const takesEdits = session?.getView()?.editable === true;
    return reason === null && isOpen && takesEdits ? { type: "editing" } : null;
  };

  const readOutcome = (): DocxEditModeResult | null => {
    const shown = shownRef.current.access;
    const editor = editorRef.current;
    switch (shown.type) {
      case "blocked":
        return shown;
      case "closed":
        // A session that ended never comes to it.
        return wasOpenRef.current || editor === null ? NOT_YET : null;
      case "loading":
        return editor === null ? NOT_YET : null;
      case "editing":
        // The editor takes the session over in a later render.
        return editor === null ? NOT_YET : readEditor(editor);
      default:
        shown satisfies never;
        return panic("Unhandled DOCX edit access");
    }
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
          return NOT_YET;
        }
      }
      const deadline = performance.now() + EDITABLE_WAIT_MS;
      while (
        shownRef.current.fieldId === asked &&
        performance.now() <= deadline
      ) {
        const outcome = readOutcome();
        if (outcome !== null) {
          return outcome;
        }
        await sleep(EDITABLE_POLL_MS);
      }
      return NOT_YET;
    },
  );
};
