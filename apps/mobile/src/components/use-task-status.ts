import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { TaskStatus } from "@stll/api-contract/entity-options";

import { useChanged } from "@/components/changes";
import { useUndoToast } from "@/components/undo-toast";
import { useOptimisticWrite } from "@/components/use-optimistic-write";
import type { AccessTokenSource } from "@/connection/session";
import { selectionHaptic } from "@/native/haptics";
import {
  createTaskWriter,
  isTaskClosed,
  isTaskOutdated,
  nextTaskStatus,
  taskStatusBefore,
} from "@/state/tasks";

/**
 * The one way the app changes a task's status, wherever the task shows: its
 * sheet's button, and its row's swipe and menu. Done, or open again once
 * finished, shown at once and reverted if it does not save. Once saved, a
 * brief Undo toast returns the task to exactly the status it had.
 */
export const useTaskStatus = ({
  from,
  matterId,
  source,
  status,
  taskId,
  version,
}: {
  /** The load the status came from. */
  from: object;
  matterId: string;
  source: AccessTokenSource;
  /** The status as the last load reported it. */
  status: string;
  taskId: string;
  /** The task's version in that load. */
  version: string;
}) => {
  const t = useTranslations("tasks");
  const showUndo = useUndoToast();
  const { failure, saving, value, write } = useOptimisticWrite({
    from,
    kind: "tasks",
    reported: status,
    source,
  });
  const changed = useChanged();
  // One for the row's life, so an Undo and a change made after the list loaded
  // again follow each other.
  const [writer] = useState(() =>
    createTaskWriter({ fetch, matterId, source, taskId, version }),
  );
  const next = nextTaskStatus(value);
  const change = () => {
    selectionHaptic();
    const reverted = taskStatusBefore(value);
    const save = async (to: TaskStatus) => {
      const saved = await writer.save({ type: "status", value: to }, version);
      if (Result.isError(saved) && isTaskOutdated(saved.error)) {
        // The list reads the task again, so trying again can succeed.
        changed("tasks");
      }
      return saved;
    };
    write(next, async () => {
      const saved = await save(next);
      if (Result.isOk(saved)) {
        showUndo({
          label: isTaskClosed(next) ? t("markedDone") : t("reopened"),
          onUndo: () => {
            write(reverted, async () => await save(reverted));
          },
        });
      }
      return saved;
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
