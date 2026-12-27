import { Suspense, use, useState } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { CommentForm } from "@/components/comment-form";
import type { PeopleLoad, PeopleSource } from "@/components/comment-form";
import { CommentRow } from "@/components/comment-row";
import { SectionTitle } from "@/components/matter-team";
import { useCan } from "@/components/role";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { createPutIntent } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import {
  createComment,
  readComments,
  writtenCommentSchema,
} from "@/state/comments";
import type { CommentsSource, WrittenComment } from "@/state/comments";
import { listTaskPeople, taskCommentsPath } from "@/state/task-comments";

type CommentsLoad = Promise<Result<WrittenComment[], ApiError>>;

type TaskCommentsProps = {
  matterId: string;
  source: AccessTokenSource;
  taskId: string;
};

/** What people say about a task, oldest first, with the box to answer in. */
export const TaskComments = (task: TaskCommentsProps) => {
  const t = useTranslations("tasks");
  const canComment = useCan({ comment: ["create"] });
  const { matterId, source, taskId } = task;
  const path = taskCommentsPath({ matterId, taskId });
  const conversation = { fetch, path, source };
  const [comments, setComments] = useState<CommentsLoad>(async () =>
    readComments(conversation, writtenCommentSchema),
  );
  const readPeople = async () =>
    await listTaskPeople({ fetch, matterId, source });
  const [load, setLoad] = useState<PeopleLoad>(readPeople);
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
      <SectionTitle title={t("comments.title")} />
      <Suspense fallback={<Loader />}>
        <CommentList
          load={comments}
          comments={conversation}
          onChanged={reload}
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

const CommentList = ({
  comments,
  load,
  onChanged,
  people,
}: {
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
  return loaded.value.map((comment) => (
    <CommentRow
      comment={comment}
      comments={comments}
      key={comment.id}
      onChanged={onChanged}
      people={people}
    />
  ));
};
