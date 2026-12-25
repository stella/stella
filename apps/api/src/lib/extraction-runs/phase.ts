import { and, eq } from "drizzle-orm";

import type { rootDb } from "@/api/db/root";
import { extractionRuns } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * How far a run got, for a start that comes back to it.
 *
 * `planning`: nothing is queued under it, so it may still be planned.
 * `not-begun`: it ended before its jobs were in the queue; a new run may try.
 * `begun`: its jobs were queued, or it had none to queue. Never start it again.
 *
 * `started_at` is written once the jobs are in the queue, and a rolled back
 * enqueue leaves it empty (see `start` and `fail` of the run store).
 */
export type ExtractionRunPhase = "planning" | "not-begun" | "begun";

const extractionRunPhase = ({
  startedAt,
  status,
}: Pick<
  typeof extractionRuns.$inferSelect,
  "startedAt" | "status"
>): ExtractionRunPhase => {
  if (status === "planning") {
    return "planning";
  }
  return status === "failed" && startedAt === null ? "not-begun" : "begun";
};

/** `undefined` when no run was recorded under the id. */
export const readExtractionRunPhase = async (
  db: Pick<typeof rootDb, "select">,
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
      startedAt: extractionRuns.startedAt,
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
