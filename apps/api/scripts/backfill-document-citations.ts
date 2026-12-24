/**
 * Governed, resumable keyset backfill for document citations.
 * Run from apps/api after migrating (dry-run by default):
 *   bun scripts/backfill-document-citations.ts [--write] [--after <entity-id>]
 * Selects only `entities.kind = 'document'` rows whose `extracted_content`
 * has `citations_outcome IN ('not_indexed', 'failed')`, and checks the
 * `db/backfill-runtime.ts` load gate before each write batch.
 *
 * `unfinished` names the documents of the page that still wait after a write
 * (exit status 1), and `nextCursor` goes on behind them. The run that reaches
 * the end answers a null cursor and names the first documents that still wait
 * anywhere: start again from the beginning to try them once more.
 */
import { Result } from "better-result";
import { and, eq, gt, inArray } from "drizzle-orm";
import { parseArgs } from "node:util";
import * as v from "valibot";

import type { Verdict } from "@stll/db-load-gate/health";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import { rootDb } from "@/api/db/root";
import { entities, extractedContent } from "@/api/db/schema";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { errorSystemFields } from "@/api/lib/errors/utils";
import { logger } from "@/api/lib/observability/logger";
import { createCursorPage } from "@/api/lib/pagination";
import { pgErrorFields } from "@/api/lib/pg-error";
import {
  type IndexEntityDependencies,
  upsertSearchDocument,
} from "@/api/lib/search/index-entity";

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

const createLoadVerdictReader = (database: BackfillDatabase) =>
  createDatabaseLoadVerdictReader({
    db: {
      transaction: async (work) =>
        await withAggregateTransaction(database, work),
    },
    tableName: "document_citations",
    warn: logger.warn,
  });

type ReadPage = (
  after: SafeId<"entity"> | undefined,
) => ReturnType<typeof readWaitingDocuments>;

type ReadUnfinishedOptions = {
  after: SafeId<"entity"> | undefined;
  /** The last document of the page just written; `null` ends the walk. */
  pageEnd: string | null;
  read: ReadPage;
};

/**
 * The documents that still wait after a page was written. Indexing stores the
 * search text even when a citation lookup fails, and stores nothing when the
 * document changed meanwhile, so only the stored outcome says that a document
 * is done.
 */
const readUnfinished = async ({
  after,
  pageEnd,
  read,
}: ReadUnfinishedOptions) => {
  const waiting = await read(pageEnd === null ? undefined : after);
  return waiting
    .map(({ entityId }) => entityId)
    .filter((entityId) => pageEnd === null || entityId <= pageEnd)
    .slice(0, PAGE_SIZE);
};

type BackfillDependencies = {
  database?: BackfillDatabase;
  read?: ReadPage;
  refresh?: (id: SafeId<"entity">) => Promise<unknown>;
  readLoadVerdict?: () => Promise<Verdict>;
};

export const backfillDocumentCitations = async (
  args: string[],
  {
    database = rootDb,
    read = async (after) => await readWaitingDocuments(database, after),
    refresh = async (id) => await upsertSearchDocument(id, { database }),
    readLoadVerdict = createLoadVerdictReader(database),
  }: BackfillDependencies = {},
) => {
  const { values } = parseArgs({
    args,
    options: {
      after: { type: "string" },
      write: { type: "boolean", default: false },
    },
    allowPositionals: false,
    strict: true,
  });
  const after =
    values.after === undefined
      ? undefined
      : toSafeId<"entity">(v.parse(v.pipe(v.string(), v.uuid()), values.after));
  const page = createCursorPage({
    rows: await read(after),
    limit: PAGE_SIZE,
    cursorForItem: ({ entityId }) => entityId,
  });
  if (values.write) {
    const verdict = await readLoadVerdict();
    if (verdict.kind === "stop" || verdict.kind === "unknown") {
      return {
        dryRun: false,
        held: true,
        scanned: 0,
        unfinished: [],
        nextCursor: after ?? null,
      };
    }
    for (const { entityId } of page.items) {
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
  }
  return {
    dryRun: !values.write,
    held: false,
    scanned: page.items.length,
    unfinished: values.write
      ? await readUnfinished({ after, pageEnd: page.nextCursor, read })
      : [],
    nextCursor: page.nextCursor,
  };
};

if (import.meta.main) {
  const result = await backfillDocumentCitations(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.unfinished.length > 0) {
    process.exitCode = 1;
  }
}
