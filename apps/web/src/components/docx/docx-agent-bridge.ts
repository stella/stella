import { TaggedError } from "better-result";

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

/** Why a comment change could not start, for the assistant to report. */
const EDIT_MODE_REFUSALS = {
  collaboration:
    "The document is being opened for editing together. Try again once it is open.",
  collaborationReadOnly: "The document is read-only for this person.",
  opening:
    "The document could not be opened for editing. Try again once it is open.",
  pendingCompatibility: "The document is still being checked. Try again soon.",
  unsafe: "The document cannot be edited here. It can only be read.",
} as const satisfies Record<DocxEditModeBlockReason, string>;

type OpenDocxForCommentsOptions = {
  /** Whether this person may edit the document at all. */
  canUnlock: boolean;
  isEditable: boolean;
  requestEditMode: (() => Promise<DocxEditModeResult>) | undefined;
};

/**
 * Opens a locked document for the comment change a person approved, as
 * accepting a suggestion does. Answers why when it stays locked.
 */
export const openDocxForComments = async ({
  canUnlock,
  isEditable,
  requestEditMode,
}: OpenDocxForCommentsOptions): Promise<
  { type: "editing" } | { type: "refused"; error: string }
> => {
  if (isEditable) {
    return { type: "editing" };
  }
  if (!canUnlock || requestEditMode === undefined) {
    return {
      type: "refused",
      error: EDIT_MODE_REFUSALS.collaborationReadOnly,
    };
  }
  const result = await requestEditMode();
  return result.type === "editing"
    ? result
    : { type: "refused", error: EDIT_MODE_REFUSALS[result.reason] };
};
