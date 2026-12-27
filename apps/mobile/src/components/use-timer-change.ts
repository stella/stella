import { useState, useTransition } from "react";

import { Result } from "better-result";

import type { ApiError } from "@/state/api-request";

export type TimerChange = {
  /** Pauses, resumes, saves or discards the timer. */
  readonly act: (change: () => Promise<Result<unknown, ApiError>>) => void;
  readonly busy: boolean;
  /** Why the last change did not save. */
  readonly failure: ApiError | null;
};

/**
 * The one change a timer can be going through. Whoever lists the timer holds
 * it, so closing and reopening the timer's sheet neither offers a second
 * change beside one still saving nor loses why it failed.
 */
export const useTimerChange = ({
  onChanged,
  onSignedOut,
}: {
  onChanged: () => void;
  onSignedOut: () => void;
}): TimerChange => {
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [busy, startBusy] = useTransition();

  const act: TimerChange["act"] = (change) => {
    startBusy(async () => {
      setFailure(null);
      const changed = await change();
      if (Result.isOk(changed)) {
        onChanged();
        return;
      }
      if (changed.error._tag === "SignedOutError") {
        onSignedOut();
        return;
      }
      setFailure(changed.error);
    });
  };
  return { act, busy, failure };
};
