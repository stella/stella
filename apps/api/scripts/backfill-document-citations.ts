/**
 * Governed, resumable keyset backfill for document citations.
 * Run from apps/api after migrating (dry-run by default):
 *   bun scripts/backfill-document-citations.ts [--write] [--after <entity-id>]
 * Selects only `entities.kind = 'document'` rows whose `extracted_content`
 * has `citations_outcome IN ('not_indexed', 'failed')`, and checks the
 * `db/backfill-runtime.ts` load gate before each write batch.
 */
import { and, eq, gt, inArray } from "drizzle-orm";
import { parseArgs } from "node:util";
import * as v from "valibot";

import type { Verdict } from "@stll/db-load-gate/health";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import { rootDb } from "@/api/db/root";
import { entities, extractedContent } from "@/api/db/schema";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { logger } from "@/api/lib/observability/logger";
import { createCursorPage } from "@/api/lib/pagination";
import { upsertSearchDocument } from "@/api/lib/search/index-entity";

const PAGE_SIZE = 100;

const readPage = async (after: SafeId<"entity"> | undefined) =>
  await rootDb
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

const defaultLoadVerdict = createDatabaseLoadVerdictReader({
  db: {
    transaction: async (work) => await withAggregateTransaction(rootDb, work),
  },
  tableName: "document_citations",
  warn: logger.warn,
});

type BackfillDependencies = {
  read?: typeof readPage;
  refresh?: (id: SafeId<"entity">) => Promise<void>;
  readLoadVerdict?: () => Promise<Verdict>;
};

export const backfillDocumentCitations = async (
  args: string[],
  {
    read = readPage,
    refresh = upsertSearchDocument,
    readLoadVerdict = defaultLoadVerdict,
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
        nextCursor: after ?? null,
      };
    }
    for (const { entityId } of page.items) {
      // Each entity rebuild owns its locks and decrypted text.
      await refresh(entityId);
    }
  }
  return {
    dryRun: !values.write,
    held: false,
    scanned: page.items.length,
    nextCursor: page.nextCursor,
  };
};

if (import.meta.main) {
  const result = await backfillDocumentCitations(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
