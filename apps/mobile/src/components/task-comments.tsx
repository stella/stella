import { Suspense, use, useRef, useState } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { CommentForm } from "@/components/comment-form";
import type { PeopleLoad, PeopleSource } from "@/components/comment-form";
import { CommentRow } from "@/components/comment-row";
import { useCan } from "@/components/role";
import { useTaskMute } from "@/components/task-mute";
import { useTaskMuteState } from "@/components/task-mute-state";
import type { MuteStateLoad } from "@/components/task-mute-state";
import type { TaskReads } from "@/components/task-reads";
import { WriteFailureNotice } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { BellIcon, BellOffIcon } from "@/icons.gen";
import { createPutIntent } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import {
  createComment,
  readComments,
  writtenCommentSchema,
} from "@/state/comments";
import type { CommentsSource, WrittenComment } from "@/state/comments";
import { listTaskPeople, taskCommentsPath } from "@/state/task-comments";
import { useUiColors } from "@/theme";

type CommentsLoad = Promise<Result<WrittenComment[], ApiError>>;

type TaskCommentsProps = {
  matterId: string;
  source: AccessTokenSource;
  taskId: string;
};

type CommentReads = Pick<TaskReads, "comments" | "muteState" | "people">;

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
  reads,
  ...task
}: TaskCommentsProps & CommentLanding & { reads: CommentReads }) => {
  const t = useTranslations("tasks");
  const canComment = useCan({ comment: ["create"] });
  const { matterId, source, taskId } = task;
  const path = taskCommentsPath({ matterId, taskId });
  const conversation = { fetch, path, source };
  const [comments, setComments] = useState<CommentsLoad>(reads.comments);
  const mute = useTaskMuteState(task, reads.muteState);
  const readPeople = async () =>
    await listTaskPeople({ fetch, matterId, source });
  const [load, setLoad] = useState<PeopleLoad>(reads.people);
  const people = {
    load,
    reload: () => {
      setLoad(readPeople());
    },
  };
  // One key per comment, kept through failed tries, so a retry stores it once.
  const [intent] = useState(() => createPutIntent(randomUUID));
  const reload = () => {
    setComments(readComments(conversation, writtenCommentSchema));
  };

  return (
    <View className="gap-2">
      <Suspense fallback={<Text variant="section">{t("comments.title")}</Text>}>
        <CommentsHeader load={mute.load} onRetry={mute.reload} task={task} />
      </Suspense>
      <Suspense fallback={<Loader />}>
        <CommentList
          commentId={commentId}
          load={comments}
          comments={conversation}
          onChanged={reload}
          onCommentShown={onCommentShown}
          people={people}
        />
      </Suspense>
      {canComment ? (
        <CommentForm
          label={t("comments.add")}
          onSaved={reload}
          people={people}
          save={async (content) =>
            await createComment(conversation, {
              body: { ...content },
              intent,
              path,
            })
          }
          source={source}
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
        <Text variant="section">{t("comments.title")}</Text>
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
            className={muted ? "" : "size-11 items-end justify-center"}
            size={muted ? "sm" : "icon"}
            variant={muted ? "secondary" : "plain"}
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
  comments,
  load,
  onChanged,
  onCommentShown,
  people,
}: CommentLanding & {
  comments: CommentsSource;
  load: CommentsLoad;
  onChanged: () => void;
  people: PeopleSource;
}) => {
  const t = useTranslations("tasks");
  const { end } = useSession();
  const loaded = use(load);
  if (Result.isError(loaded)) {
    if (loaded.error._tag === "SignedOutError") {
      end(comments.source);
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
        comments={comments}
        key={comment.id}
        onChanged={onChanged}
        people={people}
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
