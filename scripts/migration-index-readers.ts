import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";

import { HIGH_VOLUME_TABLES } from "../apps/api/src/db/high-volume-tables";
import {
  ONLINE_MIGRATION_INDEX_CUTOVERS,
  ONLINE_MIGRATION_INDEXES,
} from "../apps/api/src/db/online-migrations";
import * as schema from "../apps/api/src/db/schema";
import planContracts from "../apps/api/src/tests/query-plans/contracts.json" with { type: "json" };
import {
  checkOnlineIndexReaders,
  type OnlineIndexReaderInput,
  readBaseOnlineIndexLedger,
} from "./check-migration-safety";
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
      // The migrator renames the staged index to the final name.
      { ...staged, readerName: final.name },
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

// Its own entry, so the migration safety check never loads the schema.
if (import.meta.main) {
  const [flag, baseRef, ...rest] = Bun.argv.slice(2);
  if (
    rest.length > 0 ||
    (flag !== undefined && (flag !== "--base" || baseRef === undefined))
  ) {
    console.error(
      "Usage: bun scripts/migration-index-readers.ts [--base <ref>]",
    );
    process.exit(2);
  }
  const problems = checkOnlineIndexReaders({
    ...currentOnlineIndexReaderInput(),
    baseLedger:
      baseRef === undefined ? null : readBaseOnlineIndexLedger(baseRef),
  });
  for (const problem of problems) {
    console.error(`ERROR: ${problem}`);
  }
  if (problems.length > 0) {
    process.exit(1);
  }
}
