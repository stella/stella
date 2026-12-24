import { useRef, useState } from "react";

import { sleep } from "@stll/concurrency/sleep";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import type { LeaveWaitDialog } from "@/components/leave-wait-dialog";
import type { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { registerOpenWorkQuestion } from "@/hooks/settle-open-work";
import type { LeaveWait } from "@/hooks/settle-open-work";
import { useLeaveQuestion } from "@/hooks/use-unsaved-work";
import { detached } from "@/lib/detached";

const loadDialog = async () => await import("@/components/unsaved-work-dialog");
const loadWaitDialog = async () =>
  await import("@/components/leave-wait-dialog");

/** Most saves are over sooner; a view that only flashes tells nothing. */
const WAIT_VIEW_DELAY_MS = 300;

/** The view of what the change waits for, while it waits. */
const useWaitView = () => {
  const [view, setView] = useState<{
    Dialog: typeof LeaveWaitDialog;
    wait: LeaveWait;
  } | null>(null);
  const showWait = useLatestCallback((wait: LeaveWait) => {
    const shown = new AbortController();
    const show = async () => {
      const [loaded] = await Promise.all([
        loadWaitDialog(),
        sleep(WAIT_VIEW_DELAY_MS),
      ]);
      if (!shown.signal.aborted) {
        setView({ Dialog: loaded.LeaveWaitDialog, wait });
      }
    };
    detached(show(), "open-work-question.show-wait");
    return () => {
      shown.abort();
      setView(null);
    };
  });
  return { view, showWait };
};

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
 *  changes, and shows what the change waits for. The dialogs load once there
 *  is open work. */
export const OpenWorkQuestion = () => {
  const { ask, blocker } = useLeaveQuestion();
  const [Dialog, setDialog] = useState<typeof UnsavedWorkDialog | null>(null);
  const waitForCommit = useCommitWait();
  const { view, showWait } = useWaitView();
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
        prepare: () =>
          detached(
            Promise.all([loadDialog(), loadWaitDialog()]),
            "open-work-question.prepare",
          ),
        showWait,
      }),
    [loadAndAsk, showWait],
  );
  return (
    <>
      {Dialog !== null && <Dialog blocker={blocker} />}
      {view !== null && <view.Dialog wait={view.wait} />}
    </>
  );
};
