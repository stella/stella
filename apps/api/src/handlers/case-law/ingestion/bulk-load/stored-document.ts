import { panic, Result } from "better-result";
import { inArray, sql } from "drizzle-orm";

import { mapWithConcurrency } from "@stll/concurrency";
import { replacedBlockAnchorsOf } from "@stll/legal-ast/anchor-redirects";
import { CitationDocument } from "@stll/legal-ast/document-ast";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import type { ChunkGrant } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import { hasPreparedUsableAst } from "@/api/handlers/case-law/ingestion/pipeline/decision-projection";
import type { SafeId } from "@/api/lib/branded-types";
import {
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawAst,
  readAdmittedCaseLawText,
} from "@/api/lib/case-law/payload-read-admission";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import {
  corpusReadFailureIsPermanent,
  parsePersistedCorpusAst,
} from "@/api/lib/legal-search/corpus-storage";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";

/** Stored documents read at once: one ranged object read each. */
const STORED_DOCUMENT_READ_CONCURRENCY = 16;

/**
 * The stored addresses, and the payload columns of the rows that have none:
 * a row whose document is in object storage never ships its columns.
 */
const readStoredPointers = async (
  scopedDb: ScopedDb,
  decisionIds: readonly SafeId<"caseLawDecision">[],
) =>
  await scopedDb(
    async (tx) =>
      await tx
        .select({
          id: caseLawDecisions.id,
          textS3Key: caseLawDecisions.textS3Key,
          astS3Key: caseLawDecisions.astS3Key,
          fulltext: sql<
            string | null
          >`CASE WHEN ${caseLawDecisions.textS3Key} IS NULL THEN ${caseLawDecisions.fulltext} END`,
          documentAst:
            sql`CASE WHEN ${caseLawDecisions.astS3Key} IS NULL THEN ${caseLawDecisions.documentAst} END`.mapWith(
              caseLawDecisions.documentAst,
            ),
          generation: timestampCasToken(caseLawDecisions.updatedAt),
          redactedAt: caseLawDecisions.redactedAt,
          textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
        })
        .from(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, [...decisionIds])),
  );

type StoredPointers = Awaited<ReturnType<typeof readStoredPointers>>[number];

type ReadStoredOptions = {
  scopedDb: ScopedDb;
  decisionIds: readonly SafeId<"caseLawDecision">[];
  grant: ChunkGrant;
  signal?: AbortSignal;
};

/** Each decision's read, or that its stored copy cannot be read again. */
export type StoredDocuments<T> = ReadonlyMap<
  SafeId<"caseLawDecision">,
  { type: "read"; value: T } | { type: "unreadable" }
>;

/**
 * Read one part of each stored document, a bounded number at once. A copy
 * the store can never answer for is `unreadable`, a fact about its decision;
 * any other failure refuses the chunk (`stored-unread`), which is tried
 * again.
 */
const readStored = async <T>(
  { scopedDb, decisionIds, grant, signal }: ReadStoredOptions,
  read: (row: StoredPointers) => Promise<T>,
): Promise<Result<StoredDocuments<T>, BulkLoadRefusedError>> => {
  grant.assertCovers(decisionIds.length);
  if (decisionIds.length === 0) {
    return Result.ok(new Map());
  }
  const rows = await readStoredPointers(scopedDb, decisionIds);
  const reads = await mapWithConcurrency({
    items: rows,
    limit: STORED_DOCUMENT_READ_CONCURRENCY,
    operation: async (row) => ({
      id: row.id,
      read: await Result.tryPromise({
        try: async () => await read(row),
        catch: (cause: unknown) => cause,
      }),
    }),
  });
  signal?.throwIfAborted();
  const documents = new Map<
    SafeId<"caseLawDecision">,
    { type: "read"; value: T } | { type: "unreadable" }
  >();
  const unread: unknown[] = [];
  for (const { id, read: outcome } of reads) {
    if (outcome.isOk()) {
      documents.set(id, { type: "read", value: outcome.value });
    } else if (corpusReadFailureIsPermanent(outcome.error)) {
      documents.set(id, { type: "unreadable" });
    } else {
      unread.push(outcome.error);
    }
  }
  return unread.length === 0
    ? Result.ok(documents)
    : Result.err(
        new BulkLoadRefusedError({
          refusal: { type: "stored-unread", decisions: unread.length },
          message: `${unread.length} of ${rows.length} stored documents could not be read`,
          failures: unread,
        }),
      );
};

const readOptions = ({ scopedDb, signal }: ReadStoredOptions) => ({
  ...(signal === undefined ? {} : { signal }),
  readTombstones: async (
    locations: Parameters<ReturnType<typeof corpusTombstoneReaderForTx>>[0],
  ) =>
    await scopedDb(
      async (tx) => await corpusTombstoneReaderForTx(tx)(locations),
    ),
});

const ownerOf = ({
  id,
  generation,
  redactedAt,
  textWithdrawnAt,
}: StoredPointers) =>
  caseLawPayloadOwnerFromRow({
    decisionId: id,
    generation,
    redactedAt,
    textWithdrawnAt,
  });

/**
 * The block anchors of each stored document, which a replacement may drop:
 * null where it has no usable AST. The document itself is let go as soon as
 * its anchors are read, so a chunk never holds all of its stored documents.
 */
export const readStoredAnchors = async (options: ReadStoredOptions) =>
  await readStored(options, async (row) => {
    const ast =
      row.astS3Key === null
        ? parsePersistedCorpusAst(row.documentAst, row.id)
        : await readAdmittedCaseLawAst(ownerOf(row), row.astS3Key, {
            ...readOptions(options),
            report: { documentId: row.id },
          });
    return hasPreparedUsableAst(ast)
      ? replacedBlockAnchorsOf(new CitationDocument(ast))
      : null;
  });

/** What tells two texts apart without holding either. */
export const textDigest = (text: string): string =>
  sha256Hex(new TextEncoder().encode(text));

/** The digest of each stored text; one stored without a text reads as empty. */
export const readStoredTextDigests = async (options: ReadStoredOptions) =>
  await readStored(options, async (row) =>
    textDigest(
      row.textS3Key === null
        ? (row.fulltext ?? "")
        : await readAdmittedCaseLawText(
            ownerOf(row),
            row.textS3Key,
            readOptions(options),
          ),
    ),
  );

/** One decision's read among those asked for. */
export const storedDocumentOf = <T>(
  documents: StoredDocuments<T>,
  decisionId: SafeId<"caseLawDecision">,
) =>
  documents.get(decisionId) ??
  panic(`Decision ${decisionId} went away while its document was read`);
