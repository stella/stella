import { useState } from "react";
import type { CSSProperties } from "react";

import { useTranslations } from "use-intl";

import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { ReviewCommentActions } from "@stll/ui/review-comment-card";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import { DeleteCommentConfirm } from "@/components/delete-comment-confirm";
import { SelectionCommentNote } from "@/components/selection-comment";
import { useFormatter } from "@/i18n/formatting-context";

import { canCommentOnSkill } from "./skill-history.logic";
import type { MemberNameLookup, SkillCommentRow } from "./skill-history.logic";

const PANEL_TEXT_SCALE: CSSProperties & { "--reader-text-scale": number } = {
  "--reader-text-scale": 1,
};

type CommentListProps = {
  role: string | undefined;
  comments: readonly SkillCommentRow[];
  /** Comments anchored elsewhere are shown but not highlighted in the text. */
  currentRevisionId: string | null;
  canManage: boolean;
  userId: string;
  authorName: MemberNameLookup;
  onToggleResolved: (comment: SkillCommentRow) => void;
  onDelete: (commentId: string) => Promise<DestructiveConfirmOutcome>;
};

/**
 * Every comment on the skill body, including the ones written against a
 * revision the text has since moved past. Those stay readable but are not
 * projected into the editor: their offsets no longer describe the current text
 * and there is no re-anchoring yet.
 */
export const CommentList = ({
  role,
  comments,
  currentRevisionId,
  canManage,
  userId,
  authorName,
  onToggleResolved,
  onDelete,
}: CommentListProps) => {
  const t = useTranslations();

  if (comments.length === 0) {
    return (
      <p className="text-muted-foreground border-b px-3 py-2 text-xs">
        {t("skillHistory.commentsEmpty")}
      </p>
    );
  }

  return (
    <ScrollArea className="max-h-48 border-b">
      <ul className="divide-y" style={PANEL_TEXT_SCALE}>
        {comments.map((comment) => (
          <CommentRow
            canComment={canCommentOnSkill(role)}
            authorName={authorName}
            canDelete={canManage || comment.authorId === userId}
            comment={comment}
            isStale={comment.revisionId !== currentRevisionId}
            key={comment.id}
            onDelete={onDelete}
            onToggleResolved={onToggleResolved}
          />
        ))}
      </ul>
    </ScrollArea>
  );
};

type CommentRowProps = {
  canComment: boolean;
  comment: SkillCommentRow;
  isStale: boolean;
  canDelete: boolean;
  authorName: MemberNameLookup;
  onToggleResolved: (comment: SkillCommentRow) => void;
  onDelete: (commentId: string) => Promise<DestructiveConfirmOutcome>;
};

const CommentRow = ({
  canComment,
  comment,
  isStale,
  canDelete,
  authorName,
  onToggleResolved,
  onDelete,
}: CommentRowProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [deleting, setDeleting] = useState(false);
  const createdAt = new Date(comment.createdAt);

  return (
    <li
      className={cn("px-3 py-2", comment.resolvedAt !== null && "opacity-60")}
    >
      <SelectionCommentNote
        author={{ name: authorName(comment.authorId), image: null }}
        text={comment.body}
        metadata={
          <time
            className="text-muted-foreground text-2xs"
            dateTime={comment.createdAt}
          >
            {format.dateTime(createdAt, COMMENT_TIME_FORMAT)}
          </time>
        }
      >
        <p className="text-muted-foreground text-2xs italic">
          {comment.anchorText}
        </p>
        {isStale && (
          <p className="text-muted-foreground text-2xs">
            {t("skillHistory.commentFromEarlierRevision")}
          </p>
        )}
        {canComment && (
          <ReviewCommentActions
            canDelete={canDelete}
            deleteLabel={t("common.delete")}
            onDelete={() => {
              setDeleting(true);
            }}
            onToggleResolved={() => {
              onToggleResolved(comment);
            }}
            reopenLabel={t("inspector.review.reopen")}
            resolveLabel={t("skillHistory.resolveComment")}
            resolved={comment.resolvedAt !== null}
          />
        )}
      </SelectionCommentNote>
      <DeleteCommentConfirm
        failureFallback={t("common.unexpectedError")}
        onConfirm={async () => await onDelete(comment.id)}
        onOpenChange={setDeleting}
        open={deleting}
      />
    </li>
  );
};

const COMMENT_TIME_FORMAT = {
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  month: "short",
} as const satisfies Intl.DateTimeFormatOptions;
