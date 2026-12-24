import { useRef, useState } from "react";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import type { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { registerOpenWorkQuestion } from "@/hooks/settle-open-work";
import { useLeaveQuestion } from "@/hooks/use-unsaved-work";
import { detached } from "@/lib/detached";

const loadDialog = async () => await import("@/components/unsaved-work-dialog");

/** Waits until React has committed every change made so far. */
const useCommitWait = () => {
  const [turn, setTurn] = useState(0);
  const waitingRef = useRef<(() => void) | null>(null);
  useExternalSyncEffect(() => {
    const settle = () => waitingRef.current?.();
    settle();
    return settle;
  }, [turn]);
  return async () =>
    await new Promise<void>((resolve) => {
      waitingRef.current = resolve;
      setTurn((current) => current + 1);
    });
};

/** Asks about open work that has no dialog of its own before the session
 *  changes. The dialog loads once there is such work. */
export const OpenWorkQuestion = () => {
  const { ask, blocker } = useLeaveQuestion();
  const [Dialog, setDialog] = useState<typeof UnsavedWorkDialog | null>(null);
  const waitForCommit = useCommitWait();
  const loadAndAsk = useLatestCallback(async (isUnsaved: () => boolean) => {
    const loaded = await loadDialog();
    setDialog(() => loaded.UnsavedWorkDialog);
    await waitForCommit();
    return isUnsaved() ? await ask() : "leave";
  });
  useExternalSyncEffect(
    () =>
      registerOpenWorkQuestion({
        ask: loadAndAsk,
        prepare: () => detached(loadDialog(), "open-work-question.prepare"),
      }),
    [loadAndAsk],
  );
  return Dialog === null ? null : <Dialog blocker={blocker} />;
};
