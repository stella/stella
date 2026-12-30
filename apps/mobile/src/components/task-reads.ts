import { Result } from "better-result";

import type { AccessTokenSource } from "@/connection/session";
import type { ApiError } from "@/state/api-request";
import { readComments, writtenCommentSchema } from "@/state/comments";
import { firstRead } from "@/state/first-read";
import { readMatter } from "@/state/matter-detail";
import {
  listTaskPeople,
  readTaskMuteState,
  taskCommentsPath,
} from "@/state/task-comments";
import { createTaskWriter, readTask, taskVersion } from "@/state/tasks";
import type { TaskDetail, TaskWriter } from "@/state/tasks";

/** A task as read, with what saves changes to it and to its subtasks. */
export type ReadTask = {
  readonly children: ReadonlyMap<string, TaskWriter>;
  readonly task: TaskDetail;
  readonly writer: TaskWriter;
};

export const readTaskToEdit = async ({
  end,
  matterId,
  source,
  taskId,
}: {
  readonly end: (source: AccessTokenSource) => void;
  readonly matterId: string;
  readonly source: AccessTokenSource;
  readonly taskId: string;
}): Promise<Result<ReadTask, ApiError>> => {
  const result = await readTask({ fetch, matterId, source, taskId });
  if (Result.isError(result) && result.error._tag === "SignedOutError") {
    end(source);
  }
  return result.map((task) => {
    const writerOf = (of: TaskDetail | TaskDetail["children"][number]) =>
      createTaskWriter({
        fetch,
        matterId,
        source,
        taskId: of.id,
        version: taskVersion(of),
      });
    return {
      children: new Map(
        task.children.map((child) => [child.id, writerOf(child)]),
      ),
      task,
      writer: writerOf(task),
    };
  });
};

/**
 * What a task's screen reads as it opens, each read once. The sheet holds
 * them, above every boundary that waits (see `firstRead`).
 */
export const createTaskReads = (
  target: Parameters<typeof readTaskToEdit>[0],
) => {
  const { matterId, source, taskId } = target;
  const path = taskCommentsPath({ matterId, taskId });
  return {
    comments: firstRead(
      async () =>
        await readComments({ fetch, path, source }, writtenCommentSchema),
    ),
    matter: firstRead(
      async () => await readMatter({ fetch, matterId, source }),
    ),
    muteState: firstRead(
      async () => await readTaskMuteState({ fetch, matterId, source, taskId }),
    ),
    people: firstRead(
      async () => await listTaskPeople({ fetch, matterId, source }),
    ),
    task: firstRead(async () => await readTaskToEdit(target)),
  };
};

export type TaskReads = ReturnType<typeof createTaskReads>;
