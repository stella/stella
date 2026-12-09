import { and, eq, gte, sql } from "drizzle-orm";

import { Temporal } from "@stll/time";

import type { rootDb } from "@/api/db/root";
import { flowRuns, flowRunSteps } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAutomatedFlowRunCapLock } from "@/api/lib/db/aggregate-lock";
import { isAutomatedRunCapReached } from "@/api/lib/flows/flow-trigger-logic";
import type { FlowRunRows } from "@/api/lib/flows/start-flow-run";
import { snapshotOperationInput } from "@/api/lib/proofs/checked-transaction";

/**
 * Atomic daily spend rail for automated (schedule / file-upload) flow runs,
 * enforcing `MAX_AUTOMATED_FLOW_RUNS_PER_DEFINITION_PER_DAY`. "Today" is the
 * current UTC calendar day; manual runs are excluded via the `triggerSource`
 * discriminator.
 *
 * The count and the insert are one atomic decision: a plain count-then-insert
 * lets two concurrent triggers (a schedule tick and a file upload) both pass the
 * check and overshoot the cap. Here a per-definition advisory transaction lock
 * serializes concurrent starts for the same definition, so the count sees every
 * committed sibling run before deciding whether to insert.
 *
 * Runs on the caller's owner connection (the scheduler's, or the upload
 * trigger's, like `processExtraction`): the cap is org-wide per definition, so the count must span every workspace, which
 * an RLS-scoped, single-workspace session could not see. The run's
 * `workspace_id` still comes from a server-validated trigger source.
 */

const startOfUtcDay = (now: Date): Date =>
  new Date(
    Temporal.Instant.fromEpochMilliseconds(now.getTime())
      .toZonedDateTimeISO("UTC")
      .startOfDay().epochMilliseconds,
  );

export type InsertAutomatedFlowRunWithinCapInput = {
  definitionId: SafeId<"flowDefinition">;
  /** The definition's organization, whose row the decision holds. */
  organizationId: SafeId<"organization">;
  /**
   * Whether the run's actor may still act, decided in the insert's
   * transaction (the organization's two-factor requirement).
   */
  admitActor: (tx: Transaction) => Promise<boolean>;
  /** Pre-built run + step rows (see `buildFlowRunRows`). */
  rows: FlowRunRows;
  now?: Date;
  reservePeriod?: () => Promise<void>;
  database: Pick<typeof rootDb, "transaction">;
};

/**
 * Outcome of the gated insert. `capped` carries the observed count so the
 * caller can surface it exactly like the previous best-effort guard did; the
 * insert simply did not happen. The caller already holds the run id it built
 * the rows with, so `started` need not echo it back.
 */
export type InsertAutomatedFlowRunWithinCapResult =
  | { outcome: "started" }
  | { outcome: "capped"; dailyRunCount: number }
  | { outcome: "actor_refused" };

export const insertAutomatedFlowRunWithinCap = async (
  input: InsertAutomatedFlowRunWithinCapInput,
): Promise<InsertAutomatedFlowRunWithinCapResult> => {
  const {
    definitionId,
    organizationId,
    admitActor,
    rows,
    now = new Date(),
    reservePeriod,
    database,
  } = snapshotOperationInput(input);
  const cutoff = startOfUtcDay(now);
  return await withAutomatedFlowRunCapLock(
    { definitionId, organizationId, database },
    async (tx) => {
      if (!(await admitActor(tx))) {
        return { outcome: "actor_refused" };
      }
      const dailyRunCount = await tx.$count(
        flowRuns,
        and(
          eq(flowRuns.definitionId, definitionId),
          // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
          gte(flowRuns.createdAt, cutoff),
          sql`${flowRuns.triggerSource}->>'type' in ('schedule', 'file-upload')`,
        ),
      );
      if (isAutomatedRunCapReached(dailyRunCount)) {
        return { outcome: "capped", dailyRunCount };
      }

      await tx.insert(flowRuns).values(rows.run);
      await tx.insert(flowRunSteps).values(rows.steps);
      // A refusal rolls the inserted run back. A later commit failure may rarely
      // over-count the operational throttle; reservations are never refunded.
      await reservePeriod?.();
      return { outcome: "started" };
    },
  );
};
