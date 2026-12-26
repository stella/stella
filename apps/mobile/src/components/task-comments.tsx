import { Suspense, use, useRef, useState, useTransition } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { Alert, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { commentParts } from "@stll/api-contract/comments";
import type { CommentContent } from "@stll/api-contract/comments";
import { peopleMatching } from "@stll/api-contract/list-search";
import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";
import { Textarea } from "@stll/ui/textarea";

import { SectionTitle } from "@/components/matter-team";
import { PickerRow } from "@/components/picker-row";
import { useCan } from "@/components/role";
import { useTaskMute } from "@/components/task-mute";
import { useTaskMuteState } from "@/components/task-mute-state";
import type { MuteStateLoad } from "@/components/task-mute-state";
import { UserAvatar } from "@/components/user-avatar";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { BellIcon, BellOffIcon, PencilIcon, Trash2Icon } from "@/icons.gen";
import { createPutIntent } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import {
  personQuery,
  settledDraft,
  withBody,
  withPerson,
} from "@/state/comment-draft";
import {
  createTaskComment,
  deleteTaskComment,
  listTaskPeople,
  readTaskComments,
  updateTaskComment,
} from "@/state/task-comments";
import type { TaskComment, TaskPerson } from "@/state/task-comments";
import { useUiColors } from "@/theme";

type PeopleLoad = Promise<Result<TaskPerson[], ApiError>>;
type CommentsLoad = Promise<Result<TaskComment[], ApiError>>;

type TaskCommentsProps = {
  matterId: string;
  source: AccessTokenSource;
  taskId: string;
};

type CommentLanding = {
  /** The comment the task was opened at, which stays marked. */
  commentId: string | undefined;
  /** That comment is laid out. */
  onCommentShown: (row: React.ComponentRef<typeof View>) => void;
};

/** What people say about a task, oldest first, with the box to answer in. */
export const TaskComments = ({
  commentId,
  onCommentShown,
  ...task
}: TaskCommentsProps & CommentLanding) => {
  const t = useTranslations("tasks");
  const canComment = useCan({ comment: ["create"] });
  const target = { ...task, fetch };
  const [comments, setComments] = useState<CommentsLoad>(async () =>
    readTaskComments(target),
  );
  const mute = useTaskMuteState(task);
  const [people] = useState<PeopleLoad>(async () => listTaskPeople(target));
  // One key per comment, kept through failed tries, so a retry stores it once.
  const [intent] = useState(() => createPutIntent(randomUUID));
  const reload = () => {
    setComments(readTaskComments(target));
  };

  return (
    <View className="gap-2">
      <Suspense fallback={<SectionTitle title={t("comments.title")} />}>
        <CommentsHeader load={mute.load} onRetry={mute.reload} task={task} />
      </Suspense>
      <Suspense fallback={<Loader />}>
        <CommentList
          commentId={commentId}
          load={comments}
          onChanged={reload}
          onCommentShown={onCommentShown}
          people={people}
          task={task}
        />
      </Suspense>
      {canComment ? (
        <CommentForm
          label={t("comments.add")}
          onSaved={reload}
          people={people}
          save={async (content) =>
            await createTaskComment(target, { content, intent })
          }
          source={task.source}
          submitLabel={t("comments.comment")}
        />
      ) : null}
    </View>
  );
};

/** In the switch's place; the list under it ends a session that is over. */
const MuteReadFailure = ({
  error,
  onRetry,
}: {
  error: ApiError;
  onRetry: () => void;
}) => {
  const t = useTranslations("tasks");
  return error._tag === "SignedOutError" ? null : (
    <Button onPress={onRetry} size="sm" variant="outline">
      {t("retry")}
    </Button>
  );
};

/** The heading, with the switch that silences the task for the reader alone. */
const CommentsHeader = ({
  load,
  onRetry,
  task: { matterId, source, taskId },
}: {
  load: MuteStateLoad;
  onRetry: () => void;
  task: TaskCommentsProps;
}) => {
  const t = useTranslations("tasks");
  const mute = useTranslations("notifications.mute");
  const ui = useUiColors();
  const loaded = use(load);
  const { failure, saving, setMuteState } = useTaskMute({ source });
  const muted =
    Result.isOk(loaded) && loaded.value === NOTIFICATION_MUTE_STATE.muted;
  return (
    <>
      <View className="flex-row items-center justify-between gap-2">
        <SectionTitle title={t("comments.title")} />
        {Result.isError(loaded) ? (
          <MuteReadFailure error={loaded.error} onRetry={onRetry} />
        ) : (
          <Button
            accessibilityLabel={muted ? mute("unmute") : mute("mute")}
            disabled={saving}
            loading={saving}
            onPress={() => {
              setMuteState(
                { matterId, taskId },
                muted
                  ? NOTIFICATION_MUTE_STATE.unmuted
                  : NOTIFICATION_MUTE_STATE.muted,
              );
            }}
            size={muted ? "sm" : "icon"}
            variant={muted ? "secondary" : "ghost"}
          >
            {muted ? (
              <>
                <BellOffIcon color={ui.mutedForeground} size={16} />
                <Text>{mute("muted")}</Text>
              </>
            ) : (
              <BellIcon color={ui.mutedForeground} size={16} />
            )}
          </Button>
        )}
      </View>
      <WriteFailureNotice failure={failure} message={mute("failed")} />
    </>
  );
};

const CommentList = ({
  commentId,
  load,
  onChanged,
  onCommentShown,
  people,
  task,
}: CommentLanding & {
  load: CommentsLoad;
  onChanged: () => void;
  people: PeopleLoad;
  task: TaskCommentsProps;
}) => {
  const t = useTranslations("tasks");
  const { end } = useSession();
  const loaded = use(load);
  if (Result.isError(loaded)) {
    if (loaded.error._tag === "SignedOutError") {
      end(task.source);
      return null;
    }
    return (
      <View className="items-start gap-2">
        <Text variant="error">{t("comments.loadFailed")}</Text>
        <Button onPress={onChanged} size="sm" variant="outline">
          {t("retry")}
        </Button>
      </View>
    );
  }
  return loaded.value.map((comment) => {
    const row = (
      <CommentRow
        comment={comment}
        key={comment.id}
        onChanged={onChanged}
        people={people}
        task={task}
      />
    );
    return comment.id === commentId ? (
      <LandedComment key={comment.id} onShown={onCommentShown}>
        {row}
      </LandedComment>
    ) : (
      row
    );
  });
};

/** The comment the task was opened at, marked so it is found among the rest. */
const LandedComment = ({
  children,
  onShown,
}: React.PropsWithChildren<{
  onShown: (row: React.ComponentRef<typeof View>) => void;
}>) => {
  const row = useRef<React.ComponentRef<typeof View>>(null);
  return (
    <View
      className="bg-accent -mx-2 rounded-lg px-2"
      onLayout={() => {
        if (row.current !== null) {
          onShown(row.current);
        }
      }}
      ref={row}
    >
      {children}
    </View>
  );
};

const CommentRow = ({
  comment,
  onChanged,
  people,
  task,
}: {
  comment: TaskComment;
  onChanged: () => void;
  people: PeopleLoad;
  task: TaskCommentsProps;
}) => {
  const t = useTranslations("tasks");
  const common = useTranslations("common");
  const format = useFormatter();
  const ui = useUiColors();
  const { end } = useSession();
  const [editing, setEditing] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [deleting, startDeleting] = useTransition();
  const target = { ...task, fetch };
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
            const deleted = await deleteTaskComment(target, comment.id);
            if (Result.isOk(deleted)) {
              onChanged();
            } else if (deleted.error._tag === "SignedOutError") {
              end(task.source);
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
          await updateTaskComment(target, { commentId: comment.id, content })
        }
        source={task.source}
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

const NEW_DRAFT: CommentContent = { body: "", mentions: [] };

/**
 * The box a comment is written in. `@` lists people under the words, inside
 * the page, so what is being answered stays in view above the keyboard. The
 * words stay until they are saved.
 */
const CommentForm = ({
  initial = NEW_DRAFT,
  label,
  onCancel,
  onSaved,
  people,
  save,
  source,
  submitLabel,
}: {
  initial?: CommentContent;
  label: string;
  onCancel?: () => void;
  onSaved: () => void;
  people: PeopleLoad;
  save: (content: CommentContent) => Promise<Result<unknown, ApiError>>;
  source: AccessTokenSource;
  submitLabel: string;
}) => {
  const t = useTranslations("tasks");
  const { end } = useSession();
  const [draft, setDraft] = useState(initial);
  const [caret, setCaret] = useState(initial.body.length);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [saving, startSaving] = useTransition();
  const asked = personQuery(draft, caret);
  const content = settledDraft(draft);

  const submit = () => {
    startSaving(async () => {
      setFailure(null);
      const saved = await save(content);
      if (Result.isOk(saved)) {
        setDraft(NEW_DRAFT);
        onSaved();
      } else if (saved.error._tag === "SignedOutError") {
        end(source);
      } else {
        setFailure(writeFailure(saved.error));
      }
    });
  };

  return (
    <View className="gap-2">
      <Textarea
        accessibilityLabel={label}
        autoFocus={onCancel !== undefined}
        editable={!saving}
        onChange={({ nativeEvent: { selection, text } }) => {
          setDraft((current) => withBody(current, text, selection?.end));
        }}
        onSelectionChange={({ nativeEvent }) => {
          setCaret(nativeEvent.selection.end);
        }}
        placeholder={label}
        value={draft.body}
      />
      {asked === null || saving ? null : (
        <Suspense fallback={<Loader />}>
          <PeopleRows
            load={people}
            onChoose={(person) => {
              const next = withPerson(draft, asked, person);
              setDraft(next.draft);
              setCaret(next.caret);
            }}
            query={asked.query}
          />
        </Suspense>
      )}
      <WriteFailureNotice
        failure={failure}
        message={t("comments.saveFailed")}
      />
      <View className="flex-row justify-end gap-2">
        {onCancel === undefined ? null : (
          <Button
            disabled={saving}
            onPress={onCancel}
            size="sm"
            variant="ghost"
          >
            {t("cancel")}
          </Button>
        )}
        <Button
          disabled={content.body === "" || saving}
          loading={saving}
          onPress={submit}
          size="sm"
        >
          {submitLabel}
        </Button>
      </View>
    </View>
  );
};

const PeopleRows = ({
  load,
  onChoose,
  query,
}: {
  load: PeopleLoad;
  onChoose: (person: TaskPerson) => void;
  query: string;
}) => {
  const t = useTranslations("tasks");
  const loaded = use(load);
  if (Result.isError(loaded)) {
    return <Text variant="error">{t("comments.peopleFailed")}</Text>;
  }
  const shown = peopleMatching(loaded.value, query);
  if (shown.length === 0) {
    return <Text variant="caption">{t("comments.noPerson")}</Text>;
  }
  return (
    <View className="border-border bg-card rounded-xl border px-3">
      {shown.map((person, index) => (
        <PickerRow
          key={person.userId}
          last={index === shown.length - 1}
          onPress={() => {
            onChoose(person);
          }}
        >
          <UserAvatar
            user={{
              email: person.email,
              image: person.image ?? null,
              name: person.name,
            }}
          />
          <View className="min-w-0 flex-1">
            <Text numberOfLines={1}>{person.name}</Text>
            {loaded.value.some(
              ({ name, userId }) =>
                name === person.name && userId !== person.userId,
            ) ? (
              <Text numberOfLines={1} variant="caption">
                {person.email}
              </Text>
            ) : null}
          </View>
        </PickerRow>
      ))}
    </View>
  );
};
