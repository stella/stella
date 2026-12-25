import { panic, Result, TaggedError } from "better-result";

import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import type { SafeId } from "@/api/lib/branded-types";
import {
  MAX_WAITING_STARTS_PER_MATTER,
  WAITING_START_ABANDONED_ERROR_CODE,
} from "@/api/lib/extraction-runs/waiting-starts";
import type {
  WaitingStart,
  WaitingStartStore,
} from "@/api/lib/extraction-runs/waiting-starts";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import type { WorkflowStartStatus } from "@/api/lib/workflow-queue";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";

const WAITING_START_ABANDONED = failureSink({
  event: "workflow.waiting_start.abandoned",
  expected: [],
});
const WAITING_START_FAILED = failureSink({
  event: "workflow.waiting_start.failed",
  expected: [],
});

class WaitingStartAbandonedError extends TaggedError(
  "WaitingStartAbandonedError",
)<{
  message: string;
  runId: SafeId<"extractionRun">;
}> {}

type RunWaitingStartsArgs<TRequester> = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  waitingStarts: Pick<
    WaitingStartStore,
    "postpone" | "retryLater" | "settle" | "take"
  >;
  requesterOf: (start: WaitingStart) => TRequester;
  aiSettingsOf: (requester: TRequester) => Promise<OrgSettingsForAuth>;
  start: (
    start: WaitingStart,
    requester: TRequester,
  ) => Promise<WorkflowStartStatus>;
  /** The matter's runs changed without a run starting. */
  announce: () => void;
};

/**
 * Start what was asked for while a run held the matter, as it was asked: the
 * same documents, columns, tier and requester. A caller answered
 * `already-running` counts on this (see `playbookRunStartOutcome`).
 *
 * A matter holds one run at a time, so this starts one and leaves the rest
 * waiting for that run's end. A start its requester may no longer make, or
 * whose tries are used up, becomes a failed run with the reason.
 */
export const runWaitingStarts = async <
  TRequester extends Pick<RootRunActor<"extractionRun">, "writeDb">,
>({
  aiSettingsOf,
  announce,
  organizationId,
  requesterOf,
  start,
  waitingStarts,
  workspaceId,
}: RunWaitingStartsArgs<TRequester>): Promise<void> => {
  const giveUp = async (waiting: WaitingStart, errorCode: string) => {
    const settlement = await waitingStarts.settle(waiting, {
      type: "failed",
      errorCode,
    });
    if (settlement === "failed") {
      announce();
    }
    return settlement;
  };
  try {
    for (let tries = 0; tries < MAX_WAITING_STARTS_PER_MATTER; tries += 1) {
      const taken = await waitingStarts.take({ organizationId, workspaceId });
      if (taken.type === "none") {
        return;
      }
      const waiting = taken.start;
      if (taken.type === "last-try-used") {
        const settlement = await giveUp(
          waiting,
          WAITING_START_ABANDONED_ERROR_CODE,
        );
        if (settlement === "failed") {
          observeFailure(
            new WaitingStartAbandonedError({
              message: "A waiting workflow start kept failing",
              runId: waiting.id,
            }),
            { sink: WAITING_START_ABANDONED, ctx: { workspaceId } },
          );
        }
        continue;
      }
      const requester = requesterOf(waiting);
      const authorized = await authorizeExtractionStart({
        db: requester.writeDb,
        getOrgAISettings: async () => await aiSettingsOf(requester),
        organizationId,
        serviceTier: waiting.serviceTier,
        userId: waiting.userId,
        workspaceId,
      });
      if (Result.isError(authorized)) {
        const { answer, reason } = authorized.error;
        // The server's own trouble passes; what the organization or the
        // person may do does not.
        if (answer.status >= 500) {
          await waitingStarts.retryLater(waiting);
        } else {
          await giveUp(waiting, reason);
        }
        continue;
      }
      const status = await start(waiting, requester);
      switch (status) {
        case "started":
          await waitingStarts.settle(waiting, { type: "started" });
          return;
        case "already-running":
        case "refused":
        case "waiting-list-full":
          await waitingStarts.postpone(waiting);
          return;
        case "skipped":
          await waitingStarts.settle(waiting, { type: "nothing-to-do" });
          break;
        case "failed":
          await waitingStarts.retryLater(waiting);
          break;
        default:
          status satisfies never;
          return panic("Unknown workflow start status");
      }
    }
  } catch (error: unknown) {
    observeFailure(error, { sink: WAITING_START_FAILED, ctx: { workspaceId } });
  }
};
