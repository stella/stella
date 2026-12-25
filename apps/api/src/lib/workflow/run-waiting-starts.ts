import { panic, Result, TaggedError } from "better-result";

import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import type { SafeId } from "@/api/lib/branded-types";
import { WAITING_START_ABANDONED_ERROR_CODE } from "@/api/lib/extraction-runs/waiting-starts";
import type {
  ReleaseMatter,
  WaitingStart,
  WaitingStartStore,
} from "@/api/lib/extraction-runs/waiting-starts";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import type { WorkflowStartStatus } from "@/api/lib/workflow-queue";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import type { ExtractionStartAuthority } from "@/api/lib/workflow/extraction-start-authority";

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

type Requester = RootRunActor<"extractionRun">;

type RunWaitingStartsArgs = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  waitingStarts: Pick<
    WaitingStartStore,
    "postpone" | "retryLater" | "settle" | "take"
  >;
  requesterOf: (start: WaitingStart) => Requester;
  aiSettingsOf: (requester: Requester) => Promise<OrgSettingsForAuth>;
  start: (
    start: WaitingStart,
    requester: Requester,
    authority: ExtractionStartAuthority,
  ) => Promise<WorkflowStartStatus>;
  /** Frees the matter where this start's own run still holds it. */
  releaseMatter: ReleaseMatter;
  /** The matter's runs changed without a run starting. */
  announce: () => void;
};

const giveUp = async (
  { announce, releaseMatter, waitingStarts }: RunWaitingStartsArgs,
  waiting: WaitingStart,
  errorCode: string,
) => {
  const settlement = await waitingStarts.settle(waiting, {
    type: "failed",
    errorCode,
    releaseMatter,
  });
  if (settlement === "failed") {
    announce();
  }
  return settlement;
};

const tryOldestStart = async (args: RunWaitingStartsArgs): Promise<void> => {
  const { organizationId, waitingStarts, workspaceId } = args;
  const taken = await waitingStarts.take({ organizationId, workspaceId });
  if (taken.type === "none") {
    return;
  }
  const waiting = taken.start;
  if (taken.type === "last-try-used") {
    const settlement = await giveUp(
      args,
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
    return;
  }
  const requester = args.requesterOf(waiting);
  const authorized = await authorizeExtractionStart({
    db: requester.writeDb,
    getOrgAISettings: async () => await args.aiSettingsOf(requester),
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
      await giveUp(args, waiting, reason);
    }
    return;
  }
  const status = await args.start(waiting, requester, authorized.value);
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
      return;
    case "failed":
      await waitingStarts.retryLater(waiting);
      return;
    default:
      status satisfies never;
      return panic("Unknown workflow start status");
  }
};

/**
 * Start the longest waiting of what was asked for while a run held the matter,
 * as it was asked: the same documents, columns, tier and requester. A caller
 * answered `already-running` counts on this (see `playbookRunStartOutcome`).
 *
 * One try each time: a matter holds one run, whose end calls this again. After
 * a start that led to no run the reconciler takes the next one, within a
 * minute. A start its requester may no longer make, or whose tries are used
 * up, becomes a failed run with the reason.
 */
export const runWaitingStarts = async (
  args: RunWaitingStartsArgs,
): Promise<void> => {
  const tried = await Result.tryPromise({
    try: async () => await tryOldestStart(args),
    catch: (cause) => cause,
  });
  if (Result.isError(tried)) {
    observeFailure(tried.error, {
      sink: WAITING_START_FAILED,
      ctx: { workspaceId: args.workspaceId },
    });
  }
};
