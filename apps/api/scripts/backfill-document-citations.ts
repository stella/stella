/**
 * One keyset page per invocation. Run from apps/api after migrating.
 *   bun scripts/backfill-document-citations.ts [--write] [--after <entity-id>]
 * Pass nextCursor to --after until null. A failed page can be replayed from
 * the same cursor. The normal projection writer rechecks the source version.
 */
import { gt } from "drizzle-orm";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { rootDb } from "@/api/db/root";
import { extractedContent } from "@/api/db/schema";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { createCursorPage } from "@/api/lib/pagination";
import { upsertSearchDocument } from "@/api/lib/search/index-entity";

const PAGE_SIZE = 100;
const readPage = async (after: SafeId<"entity"> | undefined) =>
  await rootDb
    .select({ entityId: extractedContent.entityId })
    .from(extractedContent)
    .where(after ? gt(extractedContent.entityId, after) : undefined)
    .orderBy(extractedContent.entityId)
    .limit(PAGE_SIZE + 1);

export const backfillDocumentCitations = async (
  args: string[],
  read = readPage,
  refresh: (id: SafeId<"entity">) => Promise<void> = upsertSearchDocument,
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
    for (const { entityId } of page.items) {
      // db-await-in-loop: each entity rebuild owns its locks and decrypted text.
      await refresh(entityId);
    }
  }
  return {
    dryRun: !values.write,
    scanned: page.items.length,
    nextCursor: page.nextCursor,
  };
};

if (import.meta.main) {
  console.log(
    JSON.stringify(await backfillDocumentCitations(process.argv.slice(2))),
  );
}
