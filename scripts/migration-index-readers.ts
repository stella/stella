import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";

import { HIGH_VOLUME_TABLES } from "../apps/api/src/db/high-volume-tables";
import {
  ONLINE_MIGRATION_INDEX_CUTOVERS,
  ONLINE_MIGRATION_INDEXES,
} from "../apps/api/src/db/online-migrations";
import * as schema from "../apps/api/src/db/schema";
import planContracts from "../apps/api/src/tests/query-plans/contracts.json" with { type: "json" };
import type { OnlineIndexReaderInput } from "./check-migration-safety";
import ledger from "./migration-index-ledger.json" with { type: "json" };

const highVolumeTables = new Set<string>(HIGH_VOLUME_TABLES);

/**
 * The online indexes on high-volume tables, the columns each of those tables
 * stamps on every update (`$onUpdate`), and the indexes a committed query
 * plan scans. Every index on a high-volume table is built online, since a
 * schema migration may not build one there, so these are all of them.
 */
export const currentOnlineIndexReaderInput = (): Omit<
  OnlineIndexReaderInput,
  "baseLedger"
> => ({
  indexes: [
    ...ONLINE_MIGRATION_INDEXES,
    ...ONLINE_MIGRATION_INDEX_CUTOVERS.flatMap(({ staged, final }) => [
      staged,
      final,
    ]),
  ].filter(({ tableName }) => highVolumeTables.has(tableName)),
  stampedColumns: new Map(
    Object.values(schema)
      .filter((value) => is(value, PgTable))
      .map(getTableConfig)
      .filter(({ name }) => highVolumeTables.has(name))
      .map(({ name, columns }) => [
        name,
        columns
          .filter((column) => column.onUpdateFn !== undefined)
          .map((column) => column.name),
      ]),
  ),
  scannedIndexes: new Set(
    Object.values(planContracts).flatMap(({ scans }) =>
      scans.flatMap((scan) =>
        "index" in scan && typeof scan.index === "string" ? [scan.index] : [],
      ),
    ),
  ),
  ledger,
});
