import { tasksQueryRoot } from "@/lib/resource-query-roots.logic";

export const taskKeys = {
  all: tasksQueryRoot,
  detail: (workspaceId: string, taskId: string) => [
    ...taskKeys.all(workspaceId),
    taskId,
  ],
  /** Beside the task, not under it: a saved field reads the task back, and
   *  does not wait for its comments. */
  comments: (workspaceId: string, taskId: string) => [
    ...taskKeys.all(workspaceId),
    "comments",
    taskId,
  ],
  people: (workspaceId: string) => [...taskKeys.all(workspaceId), "people"],
};
