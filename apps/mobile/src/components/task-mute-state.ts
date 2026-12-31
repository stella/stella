import { startTransition } from "react";

import type { Result } from "better-result";

import type { NotificationMuteState } from "@stll/api-contract/notifications";

import { useRevisedLoad } from "@/components/changes";
import type { AccessTokenSource } from "@/connection/session";
import type { ApiError } from "@/state/api-request";
import { readTaskMuteState } from "@/state/task-comments";

export type MuteStateLoad = Promise<Result<NotificationMuteState, ApiError>>;

/**
 * Whether the person silenced a task: read when the task opens, and again
 * whenever their notifications change, on this phone or any other device. Call
 * it above the boundary that waits for `load`, which keeps the read it started.
 */
export const useTaskMuteState = (
  task: {
    matterId: string;
    source: AccessTokenSource;
    taskId: string;
  },
  first?: () => MuteStateLoad,
) => {
  const start = async (): MuteStateLoad =>
    await readTaskMuteState({ ...task, fetch });
  const [load, setLoad] = useRevisedLoad(start, ["notifications"], first);
  const reload = () => {
    startTransition(() => {
      setLoad(start());
    });
  };
  return { load, reload };
};
