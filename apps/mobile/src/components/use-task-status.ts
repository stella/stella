import { useTranslations } from "use-intl";

import { useUndoToast } from "@/components/undo-toast";
import { useOptimisticWrite } from "@/components/use-optimistic-write";
import type { AccessTokenSource } from "@/connection/session";
import { selectionHaptic } from "@/native/haptics";
import {
  isTaskClosed,
  nextTaskStatus,
  setTaskStatus,
  taskStatusBefore,
} from "@/state/tasks";

/**
 * The one way the app changes a task's status, wherever the task shows: its
 * sheet's button, and its row's swipe and menu. Done, or open again once
 * finished, shown at once with a brief Undo toast, which returns the task to
 * exactly the status it had, and reverted if it does not save.
 */
export const useTaskStatus = ({
  from,
  matterId,
  source,
  status,
  taskId,
}: {
  /** The load the status came from. */
  from: object;
  matterId: string;
  source: AccessTokenSource;
  /** The status as the last load reported it. */
  status: string;
  taskId: string;
}) => {
  const t = useTranslations("tasks");
  const showUndo = useUndoToast();
  const { failure, saving, value, write } = useOptimisticWrite({
    from,
    kind: "tasks",
    reported: status,
    source,
  });
  const next = nextTaskStatus(value);
  const change = () => {
    selectionHaptic();
    const reverted = taskStatusBefore(value);
    write(
      next,
      async () =>
        await setTaskStatus({ fetch, matterId, source, status: next, taskId }),
    );
    showUndo({
      label: isTaskClosed(next) ? t("markedDone") : t("reopened"),
      onUndo: () => {
        write(
          reverted,
          async () =>
            await setTaskStatus({
              fetch,
              matterId,
              source,
              status: reverted,
              taskId,
            }),
        );
      },
    });
  };
  return {
    change,
    closed: isTaskClosed(value),
    failure,
    saving,
    status: value,
  };
};
