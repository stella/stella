/**
 * Looks up the citations of every stored document that still waits for them.
 * Run from apps/api after migrating (dry-run by default), or from the API
 * image as /app/backfill-document-citations.js:
 *   bun scripts/backfill-document-citations.ts [--write] [--after <entity-id>]
 * Selects only `entities.kind = 'document'` rows whose `extracted_content`
 * has `citations_outcome IN ('not_indexed', 'failed')`, and walks them page by
 * page; the database load check of `db/backfill-runtime.ts` admits each page.
 * Start the image as the API task or as `case-law-replay`: rebuilding a document
 * needs the storage settings (`S3_*`), which `api-migrate` does not have.
 *
 * Prints one JSON line per page: how many documents it took up, which of them
 * still wait (`unfinished`) and the cursor of the next page. The last line
 * carries the `status` of the walk and sets the exit status:
 *   done        0  the end is reached and nothing waits
 *   unfinished  1  the end is reached; `unfinished` names the first documents
 *                  that still wait anywhere: start again without `--after`
 *   held        2  the database load check held the next page
 *   stopped     2  a stop signal ended the walk
 * After `held` or `stopped` go on with `--after <nextCursor>`, or without it
 * when it is null. A failed run prints no `status`.
 */
import { Result } from "better-result";
import { and, eq, gt, inArray } from "drizzle-orm";
import { parseArgs } from "node:util";
import * as v from "valibot";

import {
  BackfillHeldError,
  runBackfillPass,
} from "@stll/db-load-gate/backfill-pass";
import type { Verdict } from "@stll/db-load-gate/health";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";
import { Temporal } from "@stll/time";

import {
  admitScriptPage,
  BACKFILL_TABLE_CONTENTION,
  createDatabaseLoadVerdictReader,
} from "@/api/db/backfill-runtime";
import { rootDb } from "@/api/db/root";
import { entities, extractedContent } from "@/api/db/schema";
import { loadGateHealthConfig } from "@/api/env-online-index";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { errorSystemFields } from "@/api/lib/errors/utils";
import { logger } from "@/api/lib/observability/logger";
import { createCursorPage } from "@/api/lib/pagination";
import { pgErrorFields } from "@/api/lib/pg-error";
import {
  type IndexEntityDependencies,
  upsertSearchDocument,
} from "@/api/lib/search/index-entity";
import { openScriptStop } from "@/api/scripts/script-stop";

const PAGE_SIZE = 100;

type BackfillDatabase = NonNullable<IndexEntityDependencies["database"]>;

/** The next documents that wait for their citations. */
const readWaitingDocuments = async (
  database: Pick<BackfillDatabase, "select">,
  after: SafeId<"entity"> | undefined,
) =>
  await database
    .select({ entityId: extractedContent.entityId })
    .from(extractedContent)
    .innerJoin(
      entities,
      and(
        eq(entities.id, extractedContent.entityId),
        eq(entities.workspaceId, extractedContent.workspaceId),
      ),
    )
    .where(
      and(
        eq(entities.kind, "document"),
        inArray(extractedContent.citationsOutcome, ["not_indexed", "failed"]),
        after ? gt(extractedContent.entityId, after) : undefined,
      ),
    )
    .orderBy(extractedContent.entityId)
    .limit(PAGE_SIZE + 1);

/** One document is rebuilt per transaction, as any save of it does. */
const createLoadVerdictReader = () =>
  createDatabaseLoadVerdictReader({
    tableContention: BACKFILL_TABLE_CONTENTION.ORDINARY_SAVES,
    warn: logger.warn,
  });

type ReadPage = (
  after: SafeId<"entity"> | undefined,
) => ReturnType<typeof readWaitingDocuments>;

/**
 * The first documents that still wait, up to `pageEnd` or anywhere. Indexing
 * stores the search text even when a citation lookup fails, and stores nothing
 * when the document changed meanwhile, so only the stored outcome says that a
 * document is done.
 */
const readUnfinished = async (
  read: ReadPage,
  page?: { after: SafeId<"entity"> | undefined; pageEnd: SafeId<"entity"> },
) => {
  const waiting = await read(page?.after);
  return waiting
    .map(({ entityId }) => entityId)
    .filter((entityId) => page === undefined || entityId <= page.pageEnd)
    .slice(0, PAGE_SIZE);
};

const readArguments = (args: string[]) => {
  const { values } = parseArgs({
    args,
    options: {
      after: { type: "string" },
      write: { type: "boolean", default: false },
    },
    allowPositionals: false,
    strict: true,
  });
  return {
    after:
      values.after === undefined
        ? undefined
        : toSafeId<"entity">(
            v.parse(v.pipe(v.string(), v.uuid()), values.after),
          ),
    write: values.write,
  };
};

const EXIT_STATUS = {
  done: 0,
  unfinished: 1,
  held: 2,
  stopped: 2,
} as const;

type CitationPageReport = {
  dryRun: boolean;
  scanned: number;
  unfinished: SafeId<"entity">[];
  nextCursor: SafeId<"entity"> | null;
};

type CompletedWalk = CitationPageReport & { nextCursor: null };
type InterruptedWalk = Omit<CitationPageReport, "unfinished">;

type CitationWalkReport =
  | (CompletedWalk & { status: "done" })
  | (CompletedWalk & { status: "unfinished" })
  | (InterruptedWalk & { status: "held" })
  | (InterruptedWalk & { status: "stopped" });

type BackfillDependencies = {
  database?: BackfillDatabase;
  read?: ReadPage;
  refresh?: (id: SafeId<"entity">) => Promise<unknown>;
  readLoadVerdict?: () => Promise<Verdict>;
  stop: Pick<ReturnType<typeof openScriptStop>, "signal" | "sleep">;
  /** Takes the report of each page as soon as the page is done. */
  print: (page: CitationPageReport) => void;
};

export const backfillDocumentCitations = async (
  args: string[],
  {
    database = rootDb,
    read = async (after) => await readWaitingDocuments(database, after),
    refresh = async (id) =>
      await upsertSearchDocument(id, {
        database,
        lockTimeoutMs: loadGateHealthConfig().batchLockTimeoutMs,
      }),
    readLoadVerdict = createLoadVerdictReader(),
    stop,
    print,
  }: BackfillDependencies,
): Promise<CitationWalkReport> => {
  const { after, write } = readArguments(args);
  const dryRun = !write;
  const config = loadGateHealthConfig();
  let cursor = after;
  let scanned = 0;

  const pass = await runBackfillPass({
    step: async () => {
      const { sleepMs } = await admitScriptPage({
        health: {
          readVerdict: readLoadVerdict,
          settle: async () => await Promise.resolve(),
        },
        config,
        clock: () => Temporal.Now.instant().epochMilliseconds,
        signal: stop.signal,
      });
      const page = createCursorPage({
        rows: await read(cursor),
        limit: PAGE_SIZE,
        cursorForItem: ({ entityId }) => entityId,
      });
      const pageEnd = page.items.at(-1)?.entityId;
      for (const { entityId } of dryRun ? [] : page.items) {
        // A page stopped here is taken up again from its beginning, where the
        // documents it finished no longer wait.
        stop.signal.throwIfAborted();
        // Each entity rebuild owns its locks and decrypted text. One that fails
        // leaves its document waiting and does not hold up the others.
        const refreshed = await Result.tryPromise(
          async () => await refresh(entityId),
        );
        if (refreshed.isErr()) {
          logger.error("document_citations.backfill_failed", {
            entityId,
            ...errorSystemFields(refreshed.error.cause),
            ...pgErrorFields(refreshed.error.cause),
          });
        }
      }
      return {
        done: page.nextCursor === null,
        sleepMs,
        value: {
          dryRun,
          scanned: page.items.length,
          unfinished:
            dryRun || pageEnd === undefined
              ? []
              : await readUnfinished(read, { after: cursor, pageEnd }),
          nextCursor: page.nextCursor === null ? null : (pageEnd ?? null),
        },
      };
    },
    onBatch: ({ value }) => {
      cursor = value.nextCursor ?? undefined;
      scanned += value.scanned;
      print(value);
    },
    // The operator goes on from the printed cursor instead of waiting here.
    holdPolicy: "propagate",
    sleep: stop.sleep,
  });

  if (pass.isErr()) {
    const isHeld = pass.error instanceof BackfillHeldError;
    if (!isHeld && pass.error !== stop.signal.reason) {
      throw pass.error;
    }
    return {
      status: isHeld ? "held" : "stopped",
      dryRun,
      scanned,
      nextCursor: cursor ?? null,
    };
  }
  // Documents of earlier pages, or before `--after`, may still wait.
  const unfinished = dryRun ? [] : await readUnfinished(read);
  return {
    status: unfinished.length === 0 ? "done" : "unfinished",
    dryRun,
    scanned,
    unfinished,
    nextCursor: null,
  };
};

const printLine = (line: CitationPageReport | CitationWalkReport) => {
  console.info(JSON.stringify(line));
};

if (import.meta.main) {
  await runScriptWithErrorOutput(async () => {
    using stop = openScriptStop();
    const report = await backfillDocumentCitations(process.argv.slice(2), {
      stop,
      print: printLine,
    });
    printLine(report);
    // The pool would keep the process alive.
    process.exit(EXIT_STATUS[report.status]);
  });
}
