import { useRef } from "react";
import type { RefObject } from "react";

import { sleep } from "@stll/concurrency/sleep";
import type { DocxEditorRef } from "@stll/folio-react";
import { useLatestCallback } from "@stll/ui/effects";

import type { DocxEditModeResult } from "./docx-browser-editor.logic";

/** What the editor was last given to show. */
export type ShownDocument = {
  buffer: ArrayBuffer | undefined;
  isUnlocked: boolean;
};

/** The document an editor holds; it changes with every load. */
const readLoad = (editor: DocxEditorRef | null): string | null => {
  const version = editor?.getEditor()?.getCanonicalCommittedVersion() ?? null;
  return version === null ? null : version.slice(0, version.indexOf(":"));
};

const EDITABLE_POLL_MS = 16;
/** A long draft takes seconds to parse on a slow machine. */
const EDITABLE_WAIT_MS = 30_000;

type UseEditableDocumentOptions = {
  editorRef: RefObject<DocxEditorRef | null>;
  shownRef: RefObject<ShownDocument>;
};

/** Tells when the editor on screen takes edits of the open edit session. */
export const useEditableDocument = ({
  editorRef,
  shownRef,
}: UseEditableDocumentOptions) => {
  /** The document shown when the session was asked for. */
  const openedFromRef = useRef<{
    buffer: ArrayBuffer | undefined;
    load: string | null;
  } | null>(null);

  /** The session is asked for: its document may replace the one shown. */
  const noteOpening = useLatestCallback(() => {
    openedFromRef.current = {
      buffer: shownRef.current.buffer,
      load: readLoad(editorRef.current),
    };
  });

  /**
   * Whether an edit made now reaches the session's document. The session is
   * open before the editor is unlocked, and while a stored draft loads the
   * editor still shows the document from before it.
   */
  const takesEdits = useLatestCallback(() => {
    const editor = editorRef.current;
    const reason = editor?.getReadOnlyReason();
    const from = openedFromRef.current;
    const load = readLoad(editor);
    return (
      shownRef.current.isUnlocked &&
      // A review view stays read-only when unlocked; its callers say so.
      (reason === null || reason === "review-display-mode") &&
      load !== null &&
      (from === null ||
        shownRef.current.buffer === from.buffer ||
        load !== from.load)
    );
  });

  const waitUntilEditable = useLatestCallback(
    async (): Promise<DocxEditModeResult> => {
      const deadline = performance.now() + EDITABLE_WAIT_MS;
      while (!takesEdits()) {
        if (editorRef.current === null || performance.now() > deadline) {
          return { type: "blocked", reason: "opening" };
        }
        if (shownRef.current.isUnlocked) {
          // The editor holds no session to read before its view is up.
          editorRef.current.ensureEditorView({ focus: false });
        }
        // oxlint-disable-next-line no-await-in-loop -- The editor takes the session over in a later render.
        await sleep(EDITABLE_POLL_MS);
      }
      return { type: "editing" };
    },
  );

  return { noteOpening, waitUntilEditable };
};
