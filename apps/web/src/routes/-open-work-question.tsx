import { useRef, useState } from "react";

import { sleep } from "@stll/concurrency/sleep";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { registerOpenWorkQuestion } from "@/hooks/open-work";
import type { LeaveQuestion, LeaveRisk, LeaveWait } from "@/hooks/open-work";
import { useLeaveQuestion } from "@/hooks/use-unsaved-work";
import { detached } from "@/lib/detached";
import { LeaveWaitDialog } from "@/routes/-leave-wait-dialog";

/** Most saves are over sooner; a view that only flashes tells nothing. */
const WAIT_VIEW_DELAY_MS = 300;

/** The view of what the change waits for, while it waits. */
const useWaitView = () => {
  const [view, setView] = useState<LeaveWait | null>(null);
  const showWait = useLatestCallback((wait: LeaveWait) => {
    const shown = new AbortController();
    const show = async () => {
      await sleep(WAIT_VIEW_DELAY_MS);
      if (!shown.signal.aborted) {
        setView(wait);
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
 *  changes, and shows what the change waits for. */
export const OpenWorkQuestion = () => {
  const { ask, blocker } = useLeaveQuestion();
  const [risk, setRisk] = useState<LeaveRisk>("unsaved-changes");
  const waitForCommit = useCommitWait();
  const { view: wait, showWait } = useWaitView();
  const commitAndAsk = useLatestCallback(
    async ({ readRisk }: LeaveQuestion) => {
      await waitForCommit();
      const current = readRisk();
      if (current === null) {
        return "leave";
      }
      setRisk(current);
      return await ask();
    },
  );
  useExternalSyncEffect(
    () => registerOpenWorkQuestion({ ask: commitAndAsk, showWait }),
    [commitAndAsk, showWait],
  );
  return (
    <>
      <UnsavedWorkDialog blocker={blocker} risk={risk} />
      {wait !== null && <LeaveWaitDialog wait={wait} />}
    </>
  );
};
