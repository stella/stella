/**
 * The writes to the rows of background writes to SharePoint. A run is its
 * write's own bookkeeping: what the write does to a document is audited where
 * it settles.
 */
import { panic } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PgInsertValue } from "drizzle-orm/pg-core";

import { SHAREPOINT_WRITE_RUN_STATUS } from "@stll/api-contract/sharepoint";

import { sharepointWriteRuns } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

// audit: skip - a run's status is its own record; the write is audited on the document.
export const runStatusIsItsOwnRecord = async () => await Promise.resolve();

type RunRowChange =
  | { type: "queue"; values: PgInsertValue<typeof sharepointWriteRuns> }
  | {
      type: "renew-heartbeat";
      runId: SafeId<"sharepointWriteRun">;
      workspaceId: SafeId<"workspace">;
    }
  | { type: "delete"; runIds: SafeId<"sharepointWriteRun">[] };

/** The one writer of run rows outside their transitions; how many it met. */
export const changeRunRows = async (
  tx: Pick<Transaction, "delete" | "insert" | "update">,
  change: RunRowChange,
): Promise<number> => {
  // audit: skip - a run's row is its own record; the write is audited on the document.
  const met = { id: sharepointWriteRuns.id };
  switch (change.type) {
    case "queue": {
      const rows = await tx
        .insert(sharepointWriteRuns)
        .values(change.values)
        .returning(met);
      return rows.length;
    }
    case "renew-heartbeat": {
      const rows = await tx
        .update(sharepointWriteRuns)
        .set({ heartbeatAt: sql`now()` })
        .where(
          and(
            eq(sharepointWriteRuns.id, change.runId),
            eq(sharepointWriteRuns.workspaceId, change.workspaceId),
            eq(sharepointWriteRuns.status, SHAREPOINT_WRITE_RUN_STATUS.running),
          ),
        )
        .returning(met);
      return rows.length;
    }
    case "delete": {
      const rows = await tx
        .delete(sharepointWriteRuns)
        .where(inArray(sharepointWriteRuns.id, change.runIds))
        .returning(met);
      return rows.length;
    }
    default:
      change satisfies never;
      return panic("Unhandled change of a SharePoint write run");
  }
};
