import { TaggedError } from "better-result";

import { createEditorRefBridge } from "@stll/folio-agents";
import type { FolioAgentBridge } from "@stll/folio-agents";

import type { DocxEditorRef } from "./app-docx-editor";

class DocxCommentsUnavailableError extends TaggedError(
  "DocxCommentsUnavailableError",
)<{ message: string }> {}

type CreateDocxAgentBridgeOptions = {
  author: string;
  editor: DocxEditorRef;
};

/**
 * The document tools of the assistant over a live editor.
 *
 * The document owns its comments, so the bridge reads and writes them there. A
 * document that is still loading has no list yet, which is not an empty list:
 * the call is refused.
 */
export const createDocxAgentBridge = ({
  author,
  editor,
}: CreateDocxAgentBridgeOptions): FolioAgentBridge =>
  createEditorRefBridge({
    ref: editor,
    author,
    getComments: () => {
      const comments = editor.getEditor()?.getCanonicalComments() ?? null;
      if (comments === null) {
        throw new DocxCommentsUnavailableError({
          message:
            "The document's comments are not loaded yet. Try again once the document is open.",
        });
      }
      return comments;
    },
    setComments: (comments) => {
      const result = editor
        .getEditor()
        ?.applyCanonicalComment({ type: "replace", comments });
      if (result?.status !== "applied") {
        throw new DocxCommentsUnavailableError({
          message:
            result?.message ??
            "The document is not loaded yet. Try again once it is open.",
        });
      }
    },
  });
