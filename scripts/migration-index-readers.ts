import { panic } from "better-result";
import { is, SQL } from "drizzle-orm";
import {
  getTableConfig,
  type Index,
  PgDialect,
  PgTable,
} from "drizzle-orm/pg-core";

import { HIGH_VOLUME_TABLES } from "../apps/api/src/db/high-volume-tables";
import { ONLINE_LIFECYCLE } from "../apps/api/src/db/online-migration-entry";
import {
  ONLINE_MIGRATION_INDEX_CUTOVERS,
  ONLINE_MIGRATION_INDEXES,
} from "../apps/api/src/db/online-migrations";
import { onlineStepLifecycle } from "../apps/api/src/db/online-step-lifecycle";
import * as schema from "../apps/api/src/db/schema";
import type { RequiredMigrationIndex } from "../apps/api/src/lib/db/required-migration-index";
import planContracts from "../apps/api/src/tests/query-plans/contracts.json" with { type: "json" };
import releaseManifest from "../apps/landing/src/data/changelog-release-dates.json" with { type: "json" };
import {
  branchMergeBase,
  checkIndexReaders,
  formatIndexLedgerIssue,
  type IndexLedger,
  type IndexReaderInput,
  parseIndexLedger,
  readBaseIndexLedger,
} from "./check-migration-safety";
import {
  AWAITING_READER_FILE,
  checkAwaitingReader,
  parseAwaitingReader,
  readAwaitingReaderAt,
  readOnlineIndexesAt,
  readScannedIndexesAt,
  releasesAwaitingReader,
  scannedIndexesOf,
} from "./migration-index-awaiting-reader";
import awaitingSource from "./migration-index-awaiting-reader.json" with { type: "json" };
import ledgerSource from "./migration-index-ledger.json" with { type: "json" };
import { readableReleaseTag } from "./release-tag";

const highVolumeTables = new Set<string>(HIGH_VOLUME_TABLES);

const dialect = new PgDialect();

const indexSql = (part: SQL): string => dialect.sqlToQuery(part, "indexes").sql;

/**
 * The index as its definition names its columns: each key column or
 * expression, and the predicate of a partial index.
 */
const schemaIndex = (
  tableName: string,
  { config }: Index,
): RequiredMigrationIndex => {
  const name =
    config.name ?? panic(`An index on ${tableName} has no name in the schema`);
  const keys = config.columns.map((column) => {
    if (is(column, SQL)) {
      return `(${indexSql(column)})`;
    }
    if ("name" in column && typeof column.name === "string") {
      return `"${column.name}"`;
    }
    return panic(`${name} on ${tableName} keys on a column with no name`);
  });
  const predicate =
    config.where === undefined ? "" : ` WHERE (${indexSql(config.where)})`;
  return {
    definitionBody: `ON public.${tableName} USING ${config.method ?? "btree"} (${keys.join(", ")})${predicate}`,
    isUnique: config.unique,
    name,
    tableName,
  };
};

/**
 * The indexes on high-volume tables, the columns each of those tables stamps
 * on every update (`$onUpdate`), and the indexes a committed query plan
 * scans. An online index is held to the definition its migration registers;
 * every other index the schema declares there was built by a schema
 * migration, either with its table or before the rule that builds them
 * online.
 */
export const currentIndexReaderInput = (
  ledger: IndexLedger,
): Omit<IndexReaderInput, "baseLedger"> => {
  const tables = new Map(
    Object.values(schema)
      .filter((value) => is(value, PgTable))
      .map(getTableConfig)
      .filter(({ name }) => highVolumeTables.has(name))
      .map((config) => [config.name, config]),
  );
  const indexes = [
    ...ONLINE_MIGRATION_INDEXES.map((index) => ({
      ...index,
      pending:
        onlineStepLifecycle("index", index.name) === ONLINE_LIFECYCLE.pending,
    })),
    ...ONLINE_MIGRATION_INDEX_CUTOVERS.flatMap(({ staged, final }) => [
      // The migrator renames the staged index to the final name.
      { ...staged, readerName: final.name },
      final,
    ]),
  ].filter(({ tableName }) => highVolumeTables.has(tableName));
  const online = new Set(indexes.map(({ name }) => name));
  return {
    indexes,
    schemaIndexes: [...tables.values()]
      .flatMap(({ name, indexes: declared }) =>
        declared.map((index) => schemaIndex(name, index)),
      )
      .filter(({ name }) => !online.has(name)),
    stampedColumns: new Map(
      [...tables.values()].map(({ name, columns }) => [
        name,
        columns
          .filter((column) => column.onUpdateFn !== undefined)
          .map((column) => column.name),
      ]),
    ),
    scannedIndexes: scannedIndexesOf(planContracts),
    awaitingReader: parseAwaitingReader(awaitingSource, AWAITING_READER_FILE),
    ledger,
  };
};

/** The branch's ledger, validated before any run reads it. */
export const headIndexLedger = () => parseIndexLedger(ledgerSource);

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
  const head = headIndexLedger();
  if (!head.success) {
    for (const issue of head.issues) {
      console.error(`ERROR: ${formatIndexLedgerIssue(issue)}`);
    }
    process.exit(1);
  }
  const input = currentIndexReaderInput(head.ledger);
  const mergeBase = baseRef === undefined ? null : branchMergeBase(baseRef);
  const baseLedger = mergeBase === null ? null : readBaseIndexLedger(mergeBase);
  const problems = [
    ...checkIndexReaders({ ...input, baseLedger }),
    ...checkAwaitingReader({
      ...input,
      base:
        mergeBase === null
          ? null
          : {
              awaitingReader: readAwaitingReaderAt(mergeBase),
              onlineIndexes: readOnlineIndexesAt(mergeBase),
              scannedIndexes: readScannedIndexesAt(mergeBase),
              ledger: baseLedger,
            },
      // An empty list needs no release tag.
      releases:
        input.awaitingReader.length === 0
          ? []
          : releasesAwaitingReader({
              manifest: releaseManifest,
              readAt: (release) =>
                readAwaitingReaderAt(
                  readableReleaseTag(release).match({
                    ok: (tag) => tag,
                    err: panic,
                  }),
                ),
            }),
    }),
  ];
  for (const problem of problems) {
    console.error(`ERROR: ${problem}`);
  }
  if (problems.length > 0) {
    process.exit(1);
  }
}
