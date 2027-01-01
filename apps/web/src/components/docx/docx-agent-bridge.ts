import { panic, TaggedError } from "better-result";

import { createEditorRefBridge } from "@stll/folio-agents";
import type { FolioAgentBridge } from "@stll/folio-agents";

import type { DocxEditorRef } from "./app-docx-editor";
import type {
  DocxEditModeBlockReason,
  DocxEditModeResult,
} from "./docx-browser-editor.logic";

class DocxCommentsUnavailableError extends TaggedError(
  "DocxCommentsUnavailableError",
)<{ message: string }> {}

const LOADING_MESSAGE =
  "The document's comments are not loaded yet. Try again once the document is open.";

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
}: CreateDocxAgentBridgeOptions): FolioAgentBridge => {
  const readComments = () => {
    const comments = editor.getEditor()?.getCanonicalComments() ?? null;
    if (comments === null) {
      throw new DocxCommentsUnavailableError({ message: LOADING_MESSAGE });
    }
    return comments;
  };
  return createEditorRefBridge({
    ref: {
      ...editor,
      // The bridge reads every other answer than "applied" as a comment that
      // does not exist, so a refused reply to one that does is raised here.
      replyToComment: (parentId, input) => {
        const exists = readComments().some(({ id }) => id === parentId);
        const result = editor.replyToComment(parentId, input);
        if (exists && result.status !== "applied") {
          throw new DocxCommentsUnavailableError({
            message:
              result.status === "refused" ? result.message : LOADING_MESSAGE,
          });
        }
        return result;
      },
    },
    author,
    getComments: readComments,
    setComments: (comments) => {
      const result = editor
        .getEditor()
        ?.applyCanonicalComment({ type: "replace", comments });
      if (result?.status !== "applied") {
        throw new DocxCommentsUnavailableError({
          message: result?.message ?? LOADING_MESSAGE,
        });
      }
    },
  });
};

type OpenDocxForCommentsResult =
  | { type: "editing" }
  /** Not now: the person hears why, and their approval stays open. */
  | { type: "later"; reason: DocxEditModeBlockReason }
  /** Not at all: the assistant is told. */
  | { type: "refused"; error: string };

/**
 * Opens the document for the comment change a person approves, as accepting a
 * suggestion does. A host with no way to open it leaves the refusal to the
 * editor.
 */
export const openDocxForComments = async (
  requestEditMode: (() => Promise<DocxEditModeResult>) | undefined,
): Promise<OpenDocxForCommentsResult> => {
  const result = await requestEditMode?.();
  if (result === undefined || result.type === "editing") {
    return { type: "editing" };
  }
  switch (result.reason) {
    case "readOnly":
      return {
        type: "refused",
        error: "The document is read-only for this person.",
      };
    case "olderVersion":
      return {
        type: "refused",
        error:
          "This is an older version of the document. Only the current version can be edited.",
      };
    case "unsafe":
      return {
        type: "refused",
        error: "The document cannot be edited here. It can only be read.",
      };
    case "collaboration":
    case "opening":
    case "pendingCompatibility":
    case "released":
    case "reviewView":
    case "unreadable":
      return { type: "later", reason: result.reason };
    default:
      result.reason satisfies never;
      return panic("Unhandled reason why a document stays locked");
  }
};
