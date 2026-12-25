import { panic, TaggedError } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";
import { hasCurrentActiveWorkspaceMemberPermission } from "@/api/lib/db/member-authority";
import { extractionRunScope } from "@/api/lib/extraction-runs/scope";
import type { ExtractionRunStore } from "@/api/lib/extraction-runs/store";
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
  workspaceId: SafeId<"workspace">;
  extractionRuns: Pick<ExtractionRunStore, "create" | "fail"> & {
    waitingStarts: Pick<
      WaitingStartStore,
      "forget" | "postpone" | "retryLater" | "take"
    >;
  };
  requesterOf: (start: WaitingStart) => TRequester;
  start: (
    start: WaitingStart,
    requester: TRequester,
  ) => Promise<WorkflowStartStatus>;
};

/**
 * Start what was asked for while a run held the matter, as it was asked: the
 * same documents, columns, tier and requester. A caller answered
 * `already-running` counts on this (see `playbookRunStartOutcome`).
 *
 * A matter holds one run at a time, so this starts one and leaves the rest
 * waiting for that run's end. A start whose requester may no longer change the
 * matter, or whose matter takes no changes any more, is dropped.
 */
export const runWaitingStarts = async <
  TRequester extends Pick<RootRunActor<"extractionRun">, "writeDb">,
>({
  extractionRuns,
  requesterOf,
  start,
  workspaceId,
}: RunWaitingStartsArgs<TRequester>): Promise<void> => {
  const { waitingStarts } = extractionRuns;
  try {
    for (let tries = 0; tries < MAX_WAITING_STARTS_PER_MATTER; tries += 1) {
      const taken = await waitingStarts.take(workspaceId);
      if (taken.type === "none") {
        return;
      }
      if (taken.type === "accepted") {
        continue;
      }
      const { id, organizationId, userId } = taken.start;
      const runKey = { id, organizationId, workspaceId };
      if (taken.type === "abandoned") {
        // The person finds the start as a failed run in the matter's history.
        await extractionRuns.create({
          ...runKey,
          requestedBy: userId,
          scope: extractionRunScope(taken.start),
        });
        await extractionRuns.fail({
          ...runKey,
          errorCode: WAITING_START_ABANDONED_ERROR_CODE,
        });
        await waitingStarts.forget(id);
        observeFailure(
          new WaitingStartAbandonedError({
            message: "A waiting workflow start kept failing",
            runId: id,
          }),
          { sink: WAITING_START_ABANDONED, ctx: { workspaceId } },
        );
        continue;
      }
      const requester = requesterOf(taken.start);
      const allowed = await requester.writeDb(
        async (tx) =>
          await hasCurrentActiveWorkspaceMemberPermission({
            db: tx,
            organizationId,
            userId,
            workspaceId,
            permissions: { workspace: ["update"] },
          }),
      );
      if (!allowed) {
        await waitingStarts.forget(id);
        continue;
      }
      const status = await start(taken.start, requester);
      switch (status) {
        case "started":
          await waitingStarts.forget(id);
          return;
        case "already-running":
        case "refused":
          await waitingStarts.postpone(id);
          return;
        case "skipped":
          await waitingStarts.forget(id);
          break;
        case "failed":
          await waitingStarts.retryLater(id);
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
