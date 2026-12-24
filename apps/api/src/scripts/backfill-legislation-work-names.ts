/**
 * Write the names stored legislation titles state for versions stored before
 * ingestion wrote them.
 *
 * Ingestion writes a version's names in the transaction that writes the
 * version, so this is a pass over the rows that predate it. It walks
 * `legislation_documents` by id and brings each page's names up to its
 * titles (`backfillLegislationWorkNamesPage`); version rows are only read.
 *
 * Reports by default, writing nothing. `--apply` writes. The walk is bounded
 * by `--limit` versions examined and resumable with `--after <id>`, the last
 * id a run printed. Idempotent: a page already up to date plans no change, so
 * a repeated run writes nothing. Both pause while the database-load brake
 * holds.
 *
 *   # what the backfill would write
 *   bun run src/scripts/backfill-legislation-work-names.ts
 *
 *   # write, bounded and resumable
 *   bun run src/scripts/backfill-legislation-work-names.ts --apply [--limit 200000] [--page 1000] [--after <id>]
 */

import { runBackfillPass } from "@stll/db-load-gate/backfill-pass";
import { Temporal } from "@stll/time";

import {
  admitScriptPage,
  createScriptBackfillHealthReader,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import type { ScopedDb } from "@/api/db/safe-db";
import { loadGateHealthConfig } from "@/api/env-online-index";
import { backfillLegislationWorkNamesPage } from "@/api/handlers/legislation/work-name-backfill";
import type { SafeId } from "@/api/lib/branded-types";
import {
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import { brandPersistedLegislationDocumentId } from "@/api/lib/safe-id-boundaries";
import { backfillEntrypoints } from "@/api/scripts/backfill-entrypoint";
import { rejectUnknownFlags } from "@/api/scripts/repair-flags";
import { openScriptStop } from "@/api/scripts/script-stop";

/** Versions one transaction examines. */
const DEFAULT_PAGE_SIZE = 1000;
/** Versions one run examines unless `--limit` says otherwise. */
const DEFAULT_LIMIT = 200_000;

const USAGE = `Usage: bun run src/scripts/backfill-legislation-work-names.ts [options]

  --apply        Write the names. Omitted, the run only reports.
  --dry-run      Report only, the default; contradicts --apply.
  --limit <n>    Versions this run examines (default ${String(DEFAULT_LIMIT)}).
  --page <n>     Versions one transaction examines (default ${String(DEFAULT_PAGE_SIZE)}).
  --after <id>   Resume after this version id, as a previous run printed.`;

rejectUnknownFlags({ known: ["limit", "page", "after"], usage: USAGE });

const plan = backfillEntrypoints["legislation-work-names"]({
  args: process.argv.slice(2),
});
const apply = plan.apply;
const limit = plan.limit;
const afterFlag = plan.after;

// A report only reads, so it takes no lane and cannot block a writer.
const { rootDb } = apply
  ? await enterCaseLawMaintenanceLane()
  : await openCaseLawReadOnlySession({
      reads: { listedFor: "src/scripts/backfill-legislation-work-names.ts" },
    });
using stop = openScriptStop();
const db: ScopedDb = async (fn) => await rootDb.transaction(fn);

let cursor: SafeId<"legislationDocument"> | null =
  afterFlag === undefined
    ? null
    : brandPersistedLegislationDocumentId(afterFlag);
let scanned = 0;
let changedDocuments = 0;
let insertedRows = 0;
let deletedRows = 0;
const progress = { reachedEnd: false };
const runtime = apply
  ? plan.open((options) =>
      createScriptBackfillRuntime({ ...options, db: rootDb }),
    )
  : null;
const clock = () => Temporal.Now.instant().epochMilliseconds;
const config = loadGateHealthConfig();
const health = createScriptBackfillHealthReader({
  db: rootDb,
  tableName: plan.tableName,
  clock,
  config,
});

try {
  const pass = await runBackfillPass({
    step: async () => {
      const remaining = limit - scanned;
      if (runtime === null) {
        // The runtime admits an apply's pages; a report's are admitted here.
        const { sleepMs } = await admitScriptPage({
          health,
          config,
          clock,
          signal: stop.signal,
        });
        const page = await backfillLegislationWorkNamesPage({
          db,
          after: cursor,
          pageSize: Math.min(plan.initialSize, remaining),
          apply: false,
        });
        return {
          done: page.cursor === null || scanned + page.scanned >= limit,
          sleepMs,
          value: page,
        };
      }
      stop.signal.throwIfAborted();
      const result = await runtime.step(
        async ({ tx, size, cursor: persistedCursor }) => {
          const after =
            persistedCursor === null
              ? cursor
              : brandPersistedLegislationDocumentId(persistedCursor);
          const page = await backfillLegislationWorkNamesPage({
            db: async (work) => await work(tx),
            after,
            pageSize: Math.min(size, remaining),
            apply: true,
          });
          return {
            cursor: page.cursor ?? persistedCursor,
            done: page.cursor === null,
            value: page,
          };
        },
      );
      // The operator limit ends this pass without completing its durable checkpoint.
      return {
        ...result,
        done: result.done || scanned + result.value.scanned >= limit,
      };
    },
    onBatch: ({ value: page }) => {
      if (page.cursor === null) {
        progress.reachedEnd = true;
        return;
      }
      cursor = page.cursor;
      scanned += page.scanned;
      changedDocuments += page.changedDocuments;
      insertedRows += page.insertedRows;
      deletedRows += page.deletedRows;
    },
    sleep: stop.sleep,
  });
  if (pass.isErr()) {
    throw pass.error;
  }
} finally {
  await runtime?.close();
}

console.info(
  `${scanned.toLocaleString()} versions examined: ` +
    `${changedDocuments.toLocaleString()} ${apply ? "brought up to their titles" : "would change"} ` +
    `(${insertedRows.toLocaleString()} names ${apply ? "written" : "to write"}, ` +
    `${deletedRows.toLocaleString()} ${apply ? "removed" : "to remove"}).`,
);
if (!progress.reachedEnd && cursor !== null) {
  console.info(
    `Stopped at --limit ${String(limit)}; resume with --after ${cursor}.`,
  );
}
if (!apply) {
  console.info("Report only: nothing written. Re-run with --apply to write.");
}

process.exit(0);
