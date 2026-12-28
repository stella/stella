import { useCallback, useRef, useState } from "react";

import { Result } from "better-result";

import { Temporal } from "@stll/time";
import { useExternalSyncEffect } from "@stll/ui/effects";

import { readWorkspaces } from "@/api";
import {
  OutlookAPIError,
  outlookUserErrorMessage,
} from "@/lib/outlook-api-error";
import type { WorkspaceSummary } from "@/types";

/** The matter last worked on first; one never worked on comes last. */
export const byLastActivity = (
  workspaces: readonly WorkspaceSummary[],
): WorkspaceSummary[] =>
  workspaces.toSorted(
    (left, right) => activityTime(right) - activityTime(left),
  );

const activityTime = ({ lastActivityAt }: WorkspaceSummary): number =>
  lastActivityAt === null
    ? 0
    : Result.try(
        () => Temporal.Instant.from(lastActivityAt).epochMilliseconds,
      ).unwrapOr(0);

export type WorkspacesState =
  | { type: "loading" }
  /** `reason`: what stella says about it, when it says anything. */
  | { reason: string | null; type: "failed" }
  /** The matter last worked on first. */
  | { type: "ready"; workspaces: WorkspaceSummary[] };

type UseWorkspaces = {
  /** Reads the matters again, after a read that failed. */
  reload: () => void;
  state: WorkspacesState;
};

export const useWorkspaces = (): UseWorkspaces => {
  const [state, setState] = useState<WorkspacesState>({ type: "loading" });
  const loadSequence = useRef(0);

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    const result = await Result.tryPromise({
      catch: (cause) => cause,
      try: async () => await readWorkspaces(),
    });
    if (sequence !== loadSequence.current) {
      return;
    }
    if (Result.isError(result)) {
      const { error } = result;
      setState({
        reason:
          error instanceof OutlookAPIError
            ? outlookUserErrorMessage(error, null)
            : null,
        type: "failed",
      });
      return;
    }
    setState({ type: "ready", workspaces: byLastActivity(result.value) });
  }, []);

  useExternalSyncEffect(() => {
    void load();
    return () => {
      loadSequence.current += 1;
    };
  }, [load]);

  return {
    reload: () => {
      setState({ type: "loading" });
      void load();
    },
    state,
  };
};
