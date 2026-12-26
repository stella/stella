import { useState, useTransition } from "react";

import { Result } from "better-result";

import type { NotificationMuteState } from "@stll/api-contract/notifications";

import { useChanged } from "@/components/changes";
import { writeFailure } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { setTaskMuteState } from "@/state/task-comments";

/**
 * Silences a task for the person, or lets its news through again, and says
 * what went wrong when it did not. The notifications list shows the state, so
 * it reads again; `onSettled` refreshes what else does.
 */
export const useTaskMute = ({
  onSettled,
  source,
}: {
  onSettled?: () => void;
  source: AccessTokenSource;
}) => {
  const { end } = useSession();
  const changed = useChanged();
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [saving, startSaving] = useTransition();
  const setMuteState = (
    task: { matterId: string; taskId: string },
    muteState: NotificationMuteState,
  ) => {
    startSaving(async () => {
      setFailure(null);
      const written = await setTaskMuteState(
        { ...task, fetch, source },
        muteState,
      );
      if (Result.isError(written)) {
        if (written.error._tag === "SignedOutError") {
          end(source);
          return;
        }
        setFailure(writeFailure(written.error));
      }
      // Also after a failure: the answer may be lost and the change kept.
      changed("notifications");
      onSettled?.();
    });
  };
  return { failure, saving, setMuteState };
};
