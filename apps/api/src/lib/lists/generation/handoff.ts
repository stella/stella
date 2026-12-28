import { Result } from "better-result";

import { enqueueFactExtractionRun } from "@/api/lib/lists/generation/run-queue";
import type { EnqueueFactExtractionRunArgs } from "@/api/lib/lists/generation/run-queue";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { withTimeout } from "@/api/lib/with-timeout";

const HANDOFF_TIMEOUT_MS = 2000;

const HANDOFF_FAILED_SINK = failureSink({
  event: "list_fact_extraction_run.handoff_failed",
  expected: [],
});

/**
 * Queues a committed run at once. The reconcile sweep owns eventual delivery:
 * a run the queue did not take stays queued and is handed over again.
 */
export const handoffCommittedFactExtractionRun = async (
  args: EnqueueFactExtractionRunArgs,
): Promise<void> => {
  const handedOff = await Result.tryPromise({
    try: async () =>
      await withTimeout(async () => await enqueueFactExtractionRun(args), {
        label: "list-fact-extraction.handoff",
        timeoutMs: HANDOFF_TIMEOUT_MS,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(handedOff)) {
    observeFailure(handedOff.error, {
      sink: HANDOFF_FAILED_SINK,
      ctx: { runId: args.runId, workspaceId: args.workspaceId },
    });
  }
};
