import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { Alert, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { commentParts } from "@stll/api-contract/comments";
import type { CommentContent } from "@stll/api-contract/comments";
import { peopleMatching } from "@stll/api-contract/list-search";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";
import { Textarea } from "@stll/ui/textarea";

import { SectionTitle } from "@/components/matter-team";
import { PickerRow } from "@/components/picker-row";
import { useCan } from "@/components/role";
import { UserAvatar } from "@/components/user-avatar";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { PencilIcon, Trash2Icon } from "@/icons.gen";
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

/** What people say about a task, oldest first, with the box to answer in. */
export const TaskComments = (task: TaskCommentsProps) => {
  const t = useTranslations("tasks");
  const canComment = useCan({ comment: ["create"] });
  const target = { ...task, fetch };
  const [comments, setComments] = useState<CommentsLoad>(async () =>
    readTaskComments(target),
  );
  const [people] = useState<PeopleLoad>(async () => listTaskPeople(target));
  // One key per comment, kept through failed tries, so a retry stores it once.
  const [intent] = useState(() => createPutIntent(randomUUID));
  const reload = () => {
    setComments(readTaskComments(target));
  };

  return (
    <View className="gap-2">
      <SectionTitle title={t("comments.title")} />
      <Suspense fallback={<Loader />}>
        <CommentList
          load={comments}
          onChanged={reload}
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

const CommentList = ({
  load,
  onChanged,
  people,
  task,
}: {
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
  return loaded.value.map((comment) => (
    <CommentRow
      comment={comment}
      key={comment.id}
      onChanged={onChanged}
      people={people}
      task={task}
    />
  ));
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
  const format = useFormatter();
  const ui = useUiColors();
  const { end } = useSession();
  const [editing, setEditing] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [deleting, startDeleting] = useTransition();
  const target = { ...task, fetch };
  const name = comment.authorName ?? t("comments.formerMember");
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
        submitLabel={t("comments.save")}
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
          {commentParts(comment).map((part, index) =>
            part.type === "person" ? (
              // oxlint-disable-next-line react/no-array-index-key -- parts of one stored comment never move
              <Text className="bg-muted font-medium" key={index}>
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
        onChangeText={(body) => {
          setDraft((current) => withBody(current, body, caret));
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
