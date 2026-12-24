/**
 * Governed, resumable keyset backfill for document citations.
 * Run from apps/api after migrating (dry-run by default):
 *   bun scripts/backfill-document-citations.ts [--write] [--after <entity-id>]
 * Selects only `entities.kind = 'document'` rows whose `extracted_content`
 * has `citations_outcome IN ('not_indexed', 'failed')`, and checks the
 * `db/backfill-runtime.ts` load gate before each write batch.
 *
 * `unfinished` lists the documents that still wait after a write, and
 * `nextCursor` stays before the first of them, so the next run tries them
 * again beside the documents that follow (exit status 1; a null cursor then
 * means from the beginning). Only a cursor the operator writes by hand
 * passes one: `failedBefore` names those of the page whose lookup had failed
 * already when it was read.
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
    .select({
      entityId: extractedContent.entityId,
      citationsOutcome: extractedContent.citationsOutcome,
    })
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
  /** The last document of the page just written. */
  pageEnd: SafeId<"entity">;
  read: ReadPage;
};

/**
 * The documents up to the end of a written page that still wait. Indexing
 * stores the search text even when a citation lookup fails, and stores
 * nothing when the document changed meanwhile, so only the stored outcome
 * says that a document is done.
 */
const readUnfinished = async ({
  after,
  pageEnd,
  read,
}: ReadUnfinishedOptions) =>
  (await read(after))
    .map(({ entityId }) => entityId)
    .filter((entityId) => entityId <= pageEnd);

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
  const failedBefore = page.items
    .filter(({ citationsOutcome }) => citationsOutcome === "failed")
    .map(({ entityId }) => entityId);
  if (values.write) {
    const verdict = await readLoadVerdict();
    if (verdict.kind === "stop" || verdict.kind === "unknown") {
      return {
        dryRun: false,
        held: true,
        scanned: 0,
        failedBefore,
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
  const pageEnd = page.items.at(-1)?.entityId;
  const unfinished =
    values.write && pageEnd !== undefined
      ? await readUnfinished({ after, pageEnd, read })
      : [];
  const firstUnfinished = unfinished.at(0);
  return {
    dryRun: !values.write,
    held: false,
    scanned: page.items.length,
    failedBefore,
    unfinished,
    nextCursor:
      firstUnfinished === undefined
        ? page.nextCursor
        : (page.items.findLast(({ entityId }) => entityId < firstUnfinished)
            ?.entityId ??
          after ??
          null),
  };
};

if (import.meta.main) {
  const result = await backfillDocumentCitations(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.unfinished.length > 0) {
    process.exitCode = 1;
  }
}
