import type { CommentContent } from "@stll/api-contract/comments";

import {
  refusedDraft,
  typedDraft,
} from "@/components/comments/comment-draft.logic";
import type {
  CommentAnswer,
  CommentDraft,
} from "@/components/comments/comment-draft.logic";
import {
  discardTabDraft,
  endSavedTabDraft,
  tabDraft,
  updateTabDraft,
} from "@/components/inspector/tab-drafts";

type CommentDraftSlot = {
  held: () => CommentDraft | undefined;
  hold: (draft: CommentDraft) => void;
  discard: () => void;
  endSaved: (saved: CommentDraft) => void;
};

const draftActions = ({ held, hold, discard, endSaved }: CommentDraftSlot) => ({
  keep: (content: CommentContent) => hold(typedDraft(held(), content)),
  discard,
  /** Marks `content` as on its way; its answer goes to what is returned. */
  send: (content: CommentContent) => {
    const { promise, resolve } = Promise.withResolvers<CommentAnswer>();
    const sending = {
      status: "saving",
      sent: content,
      content,
      answer: promise,
    } as const;
    hold(sending);
    return (answer: CommentAnswer) => {
      const left =
        answer === "refused" ? refusedDraft(held(), sending) : undefined;
      if (answer === "saved") {
        endSaved(sending);
      } else if (left === undefined) {
        discard();
      } else {
        hold(left);
      }
      resolve(answer);
    };
  },
});

/** The new comment written in a tab. */
export const tabCommentDraft = (tabId: string) =>
  draftActions({
    held: () => tabDraft(tabId)?.comment,
    hold: (comment) => updateTabDraft(tabId, { comment }),
    discard: () => discardTabDraft(tabId, "comment"),
    endSaved: (comment) => endSavedTabDraft(tabId, { comment }),
  });

/** The change to one written comment, among those of its tab. */
export const tabCommentEditDraft = (tabId: string, commentId: string) => {
  const edits = () => tabDraft(tabId)?.commentEdits ?? {};
  return draftActions({
    held: () => edits()[commentId],
    hold: (edit) =>
      updateTabDraft(tabId, {
        commentEdits: { ...edits(), [commentId]: edit },
      }),
    discard: () => {
      const { [commentId]: _, ...others } = edits();
      if (Object.keys(others).length === 0) {
        discardTabDraft(tabId, "commentEdits");
      } else {
        updateTabDraft(tabId, { commentEdits: others });
      }
    },
    endSaved: (edit) =>
      endSavedTabDraft(tabId, { commentEdits: { [commentId]: edit } }),
  });
};
