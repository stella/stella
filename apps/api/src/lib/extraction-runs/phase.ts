import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { extractionRuns } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { ExtractionRunDb } from "@/api/lib/extraction-runs/store";

/**
 * How far a run got, for a start that comes back to it.
 *
 * `planning`: no document of it is done, so it may be planned.
 * `part-queued`: documents of it are done, but not all of its jobs reached the
 * queue. Whoever still holds the matter for it queues the rest.
 * `not-begun`: it failed before its jobs were in the queue; a new run may try.
 * `begun`: its jobs were queued, or it had none to queue. Never start it again.
 *
 * Only `jobs_queued_at` says that every job is in the queue: a worker moves the
 * status and the progress as soon as it has the first one.
 */
export type ExtractionRunPhase =
  "planning" | "part-queued" | "not-begun" | "begun";

const extractionRunPhase = ({
  jobsQueuedAt,
  status,
}: Pick<
  typeof extractionRuns.$inferSelect,
  "jobsQueuedAt" | "status"
>): ExtractionRunPhase => {
  if (jobsQueuedAt !== null) {
    return "begun";
  }
  switch (status) {
    case "planning":
      return "planning";
    case "running":
      return "part-queued";
    case "failed":
      return "not-begun";
    // Every document is done, or there was none.
    case "finalizing":
    case "completed":
    case "skipped":
      return "begun";
    default:
      status satisfies never;
      return panic("Unknown extraction run status");
  }
};

/** `undefined` when no run was recorded under the id. */
export const readExtractionRunPhase = async (
  db: Pick<ExtractionRunDb, "select">,
  {
    id,
    organizationId,
    workspaceId,
  }: {
    id: SafeId<"extractionRun">;
    organizationId: SafeId<"organization">;
    workspaceId: SafeId<"workspace">;
  },
): Promise<ExtractionRunPhase | undefined> => {
  const [run] = await db
    .select({
      jobsQueuedAt: extractionRuns.jobsQueuedAt,
      status: extractionRuns.status,
    })
    .from(extractionRuns)
    .where(
      and(
        eq(extractionRuns.id, id),
        eq(extractionRuns.organizationId, organizationId),
        eq(extractionRuns.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return run && extractionRunPhase(run);
};
