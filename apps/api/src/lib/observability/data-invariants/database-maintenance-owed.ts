import { inArray } from "drizzle-orm";

import { DAY_IN_MS, Temporal } from "@stll/time";

import type { OnlineMaintenanceUnit } from "@/api/db/online-migration-connection";
import { databaseBackfillStates } from "@/api/db/schema";
import {
  DATA_INVARIANT_ID,
  type DataInvariant,
  type DataInvariantReadDb,
  judgeDataInvariant,
} from "@/api/lib/observability/data-invariants/invariant";

/** Long enough for a release to ship the unit and an operator to start it. */
const MAX_OWED_DAYS = 7;

/**
 * The UTC day a migration folder's 14-digit stamp starts with. Only the day is
 * read: the rest orders migrations and is not always a time of day.
 */
const MIGRATION_DAY = /^(\d{4})(\d{2})(\d{2})\d{6}_.*$/u;

/** Throws on a folder without a stamped day; the registry holds none. */
const introducedAt = (folder: string): number =>
  Temporal.Instant.from(folder.replace(MIGRATION_DAY, "$1-$2-$3T00:00:00Z"))
    .epochMilliseconds;

/** A registry entry's maintenance units and the migration they came with. */
type MaintenanceEntry = {
  introducedBy: string;
  values: readonly Pick<OnlineMaintenanceUnit, "name" | "isComplete">[];
};

/**
 * Every maintenance unit is completed within a week of the migration that
 * introduced it. No rollout runs one: only an operator starts it, so a unit
 * nobody started would otherwise stay unnoticed. One that is no longer needed
 * is removed from the registry.
 */
export const databaseMaintenanceOwedInvariant = ({
  db,
  entries,
}: {
  db: DataInvariantReadDb;
  entries: readonly MaintenanceEntry[];
}): DataInvariant<
  "maintenance-unfinished",
  typeof DATA_INVARIANT_ID.databaseMaintenanceOwed
> => ({
  id: DATA_INVARIANT_ID.databaseMaintenanceOwed,
  owner: "database",
  severity: "warning",
  check: async ({ now }) => {
    const units = entries.flatMap(({ introducedBy, values }) =>
      values.map(({ name, isComplete }) => ({
        name,
        isComplete,
        introducedAt: introducedAt(introducedBy),
      })),
    );
    if (units.length === 0) {
      return judgeDataInvariant(0, []);
    }
    const rows = await db(
      async (tx) =>
        await tx
          .select({
            name: databaseBackfillStates.name,
            receipt: databaseBackfillStates.cursor,
          })
          .from(databaseBackfillStates)
          .where(
            inArray(
              databaseBackfillStates.name,
              units.map(({ name }) => name),
            ),
          )
          .limit(units.length),
    );
    const receipts = new Map(rows.map(({ name, receipt }) => [name, receipt]));
    return judgeDataInvariant(
      units.length,
      units.flatMap((unit) => {
        const days = Math.floor(
          (now.getTime() - unit.introducedAt) / DAY_IN_MS,
        );
        // No row and no receipt both mean the unit has recorded nothing.
        const receipt = receipts.get(unit.name) ?? null;
        return days < MAX_OWED_DAYS || unit.isComplete(receipt)
          ? []
          : [
              {
                target: unit.name,
                reason: "maintenance-unfinished" as const,
                observed: days,
                expected: `completed within ${MAX_OWED_DAYS} days; start the ${unit.name} launcher (db:drain-pending-online --maintenance-unit=${unit.name}), or remove the unit`,
              },
            ];
      }),
    );
  },
});
