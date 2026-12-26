import { useState, useTransition } from "react";

import { Result } from "better-result";
import { Alert, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { commentParts } from "@stll/api-contract/comments";
import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { CommentForm } from "@/components/comment-form";
import type { OffersPerson, PeopleSource } from "@/components/comment-form";
import { UserAvatar } from "@/components/user-avatar";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import { useSession } from "@/connection/session-provider";
import { PencilIcon, Trash2Icon } from "@/icons.gen";
import type { ApiError } from "@/state/api-request";
import { deleteComment, updateComment } from "@/state/comments";
import type {
  CommentPerson,
  CommentsSource,
  WrittenComment,
} from "@/state/comments";
import { useUiColors } from "@/theme";

/** One comment, with editing and deleting for whoever wrote it. */
export const CommentRow = <TPerson extends CommentPerson>({
  comment,
  comments,
  explain,
  offers,
  onChanged,
  people,
}: {
  comment: WrittenComment;
  /** The conversation it belongs to. */
  comments: CommentsSource;
  explain?: ((error: ApiError) => string | null) | undefined;
  offers?: OffersPerson<TPerson>;
  onChanged: () => void;
  /** Whom an edit of it can name. */
  people: PeopleSource<TPerson>;
}) => {
  const t = useTranslations("tasks");
  const common = useTranslations("common");
  const format = useFormatter();
  const ui = useUiColors();
  const { end } = useSession();
  const [editing, setEditing] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [deleting, startDeleting] = useTransition();
  const name = comment.authorName ?? common("formerMember");
  const written = format.dateTime(new Date(comment.createdAt), {
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    month: "short",
  });

  const remove = () => {
    Alert.alert(t("comments.deleteTitle"), t("comments.cannotBeUndone"), [
      { style: "cancel", text: t("cancel") },
      {
        onPress: () => {
          startDeleting(async () => {
            setFailure(null);
            const deleted = await deleteComment(comments, comment.id);
            if (Result.isOk(deleted)) {
              onChanged();
            } else if (deleted.error._tag === "SignedOutError") {
              end(comments.source);
            } else {
              setFailure(writeFailure(deleted.error));
            }
          });
        },
        style: "destructive",
        text: t("comments.delete"),
      },
    ]);
  };

  if (editing) {
    return (
      <CommentForm
        explain={explain}
        offers={offers}
        initial={{ body: comment.body, mentions: comment.mentions }}
        label={t("comments.edit")}
        onCancel={() => {
          setEditing(false);
        }}
        onSaved={() => {
          setEditing(false);
          onChanged();
        }}
        people={people}
        save={async (content) =>
          await updateComment(comments, { commentId: comment.id, content })
        }
        source={comments.source}
        submitLabel={common("save")}
      />
    );
  }
  return (
    <View className="flex-row items-start gap-3 py-2">
      <UserAvatar
        user={{
          email: null,
          image: comment.authorImage ?? null,
          name,
        }}
      />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text numberOfLines={1} variant="label">
          {name}
        </Text>
        <Text variant="caption">
          {comment.editedAt === null
            ? written
            : `${written} · ${t("comments.edited")}`}
        </Text>
        <Text selectable>
          {commentParts(comment).map((part) =>
            part.type === "person" ? (
              <Text className="bg-muted font-medium" key={part.start}>
                {part.name}
              </Text>
            ) : (
              part.text
            ),
          )}
        </Text>
        <WriteFailureNotice
          failure={failure}
          message={t("comments.deleteFailed")}
        />
      </View>
      {comment.mine ? (
        <View className="flex-row">
          <Button
            accessibilityLabel={t("comments.edit")}
            disabled={deleting}
            onPress={() => {
              setEditing(true);
            }}
            size="icon"
            variant="ghost"
          >
            <PencilIcon color={ui.mutedForeground} size={16} />
          </Button>
          <Button
            accessibilityLabel={t("comments.delete")}
            disabled={deleting}
            onPress={remove}
            size="icon"
            variant="ghost"
          >
            <Trash2Icon color={ui.mutedForeground} size={16} />
          </Button>
        </View>
      ) : null}
    </View>
  );
};
