import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { commentParts } from "@stll/api-contract/comments";
import type { CommentContent } from "@stll/api-contract/comments";
import { ReviewCommentCard } from "@stll/ui/review-comment-card";

import { CommentBox } from "@/components/comments/comment-box";
import type { CommentDraft } from "@/components/comments/comment-box";
import type { CommentPeople } from "@/components/comments/people-list";
import { DeleteCommentConfirm } from "@/components/delete-comment-confirm";
import { ReferenceChip } from "@/components/references/reference-chip";
import { useRelativeTime } from "@/i18n/formatting-context";
import type { SafeId } from "@/lib/safe-id";

/** A written comment, as every place that shows people's comments reads it. */
type WrittenComment = CommentContent & {
  id: SafeId<"comment">;
  authorId: string | null;
  authorImage: string | null;
  /** Null when the row policy of `user` hides the author from the reader. */
  authorName: string | null;
  createdAt: string | Date;
  editedAt: string | Date | null;
  mine: boolean;
};

type CommentRowProps = {
  comment: WrittenComment;
  /** Whom an edit of it can name. */
  people: CommentPeople;
  /** Where an unsaved edit lives while the comment is not on the page. */
  draft?: CommentDraft | undefined;
  onSave: (edit: {
    commentId: SafeId<"comment">;
    content: CommentContent;
  }) => Promise<Result<void, unknown>>;
  /** Rejects when it was not deleted; the confirmation then says so. */
  onDelete: (commentId: SafeId<"comment">) => Promise<unknown>;
};

/** One comment, with editing and deleting for whoever wrote it. */
export const CommentRow = ({
  comment,
  people,
  draft,
  onSave,
  onDelete,
}: CommentRowProps) => {
  const t = useTranslations();
  const relativeTime = useRelativeTime();
  const [state, setState] = useState<"shown" | "editing" | "deleting">(
    draft?.content !== undefined ? "editing" : "shown",
  );
  const endEdit = () => {
    draft?.keep(undefined);
    setState("shown");
  };
  const time = relativeTime(comment.createdAt);
  const save = async (content: CommentContent) => {
    const saved = await onSave({ commentId: comment.id, content });
    if (Result.isOk(saved)) {
      endEdit();
    }
    return saved;
  };
  const confirmDelete = async () => {
    await onDelete(comment.id);
    return "done" as const;
  };

  if (state === "editing") {
    return (
      <div className="px-3 py-2">
        <CommentBox
          initial={{ body: comment.body, mentions: comment.mentions }}
          label={t("legalReader.annotations.editComment")}
          draft={draft}
          onCancel={endEdit}
          onSubmit={save}
          people={people}
          submitLabel={t("common.save")}
        />
      </div>
    );
  }
  return (
    <>
      <ReviewCommentCard
        author={{
          deleted: comment.authorId === null,
          image: comment.authorImage,
          name: comment.authorName ?? t("avt.history.formerMember"),
        }}
        body={
          <span className="leading-5 whitespace-pre-wrap">
            {commentParts(comment).map((part) =>
              part.type === "person" ? (
                <ReferenceChip
                  interactive={false}
                  key={part.start}
                  reference={{
                    type: "user",
                    userId: part.userId,
                    label: part.name,
                  }}
                />
              ) : (
                part.text
              ),
            )}
          </span>
        }
        canDelete={comment.mine}
        deleteLabel={t("common.deleteComment")}
        editLabel={t("legalReader.annotations.editComment")}
        formattedTime={
          comment.editedAt === null ? time : `${time} · ${t("common.edited")}`
        }
        onDelete={() => setState("deleting")}
        onEdit={comment.mine ? () => setState("editing") : undefined}
        timestamp={comment.createdAt}
      />
      <DeleteCommentConfirm
        failureFallback={t("tasks.commentDeleteFailed")}
        onConfirm={confirmDelete}
        onOpenChange={(open) => setState(open ? "deleting" : "shown")}
        open={state === "deleting"}
      />
    </>
  );
};
