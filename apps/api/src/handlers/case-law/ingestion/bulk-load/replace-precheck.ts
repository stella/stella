import { panic, Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import {
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  sharedTextRuleEpoch,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  type CaseLawBulkLoadExceptionKind,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { ChunkGrant } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import {
  type BulkChunkRecord,
  type BulkPrecheck,
  precheckBulkChunkTx,
} from "@/api/handlers/case-law/ingestion/bulk-load/precheck";
import {
  type BulkRecordOverflow,
  bulkRecordOverflows,
} from "@/api/handlers/case-law/ingestion/bulk-load/record-fit";
import type { BulkRecordWrites } from "@/api/handlers/case-law/ingestion/bulk-load/record-writes";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
  compareStoredContent,
  readStoredSatellitesTx,
  reusableFilesOf,
  snapshotOf,
  STATED_COLUMNS,
  type StoredFiles,
} from "@/api/handlers/case-law/ingestion/bulk-load/stored-content";
import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import type { SafeId } from "@/api/lib/branded-types";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";

/** One decision line with its loosely carried fields read. */
export type ReplaceChunkRecord = BulkChunkRecord & { writes: BulkRecordWrites };

/** What keeps a stored decision, or a line with none, from being replaced. */
type HeldStoredKind = Extract<
  CaseLawBulkLoadExceptionKind,
  | "not-stored"
  | "stored"
  | "redacted"
  | "withdrawn"
  | "newer-stored"
  | "upload-pending"
  | "identity-reserved"
  | "identity-retired"
  | "identity-legacy"
>;

type ReplacePrecheckException = { line: number; sourceDocumentId: string } & (
  | { kind: HeldStoredKind }
  | { kind: "field-overlong"; overflows: readonly BulkRecordOverflow[] }
);

/** A stored decision its record replaces, and what about it differs. */
export type PlannedReplacement = {
  line: number;
  sourceDocumentId: string;
  /** The stored row's own id, which the replacement keeps. */
  decisionId: SafeId<"caseLawDecision">;
  /** Stated content differs, or only an older parser read the same content. */
  change: "content" | "parser-version";
  /** The content hash the decision has once it is replaced. */
  incomingHash: string;
  /** The stored row's last modification, as the comparison read it. */
  generation: StoredRow["generation"];
  /**
   * The row's own files, where the record would store the same bytes and
   * readers serve them all.
   */
  reusableFiles: StoredFiles | null;
  /** The content hash of the document the row holds now. */
  storedContentHash: string | null;
  /** Whether the new document's text, sections or AST differ from the stored. */
  documentDiffers: boolean;
  /** The stored text's size, or null where the row does not record it. */
  storedFulltextBytes: number | null;
  identifiersDiffer: boolean;
  /** Never true of a record that names no judges. */
  judgesDiffer: boolean;
  /** The court differs, whose roster the decision's judges are keyed to. */
  courtDiffers: boolean;
};

type ReplacePrecheck = {
  /** In line order. */
  replaceable: PlannedReplacement[];
  /** Lines whose stored decision already holds what they state. */
  unchanged: number[];
  /** In line order: the lines a replacement leaves alone, and why. */
  exceptions: ReplacePrecheckException[];
};

/** What stored decisions hold, as a replacement and its restore compare it. */
export const readStoredRowsTx = async (
  tx: Pick<Transaction, "select">,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  grant: ChunkGrant,
) => {
  grant.assertCovers(decisionIds.length);
  return decisionIds.length === 0
    ? []
    : await tx
        .select({
          ...STATED_COLUMNS,
          id: caseLawDecisions.id,
          sourceId: caseLawDecisions.sourceId,
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
          contentHash: caseLawDecisions.contentHash,
          textS3Key: caseLawDecisions.textS3Key,
          normalizedS3Key: caseLawDecisions.normalizedS3Key,
          astS3Key: caseLawDecisions.astS3Key,
          sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
          generation: timestampCasToken(caseLawDecisions.updatedAt),
          fulltextBytes: caseLawDecisions.fulltextBytes,
          extractionWarnings: caseLawDecisions.extractionWarnings,
          parserVersion: caseLawDecisions.parserVersion,
          sharedTextRuleEpoch: caseLawDecisions.sharedTextRuleEpoch,
          corpusMirrorStatus: caseLawDecisions.corpusMirrorStatus,
          redactedAt: caseLawDecisions.redactedAt,
          textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
          retiredAt: caseLawDecisions.retiredAt,
        })
        .from(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, [...decisionIds]));
};

type StoredRow = Awaited<ReturnType<typeof readStoredRowsTx>>[number];

/** What a record says of the parser and the text rules that read it. */
type ReadingRecord = Pick<BulkDecisionRecord, "row" | "parseProof">;

/**
 * What no writer of a document puts one back over, the stricter reason first:
 * the content was taken down, or the row answers through another decision.
 */
export const removedRowKindOf = (
  stored: Pick<StoredRow, "redactedAt" | "textWithdrawnAt" | "retiredAt">,
) => {
  if (stored.redactedAt !== null) {
    return "redacted" as const;
  }
  if (stored.textWithdrawnAt !== null) {
    return "withdrawn" as const;
  }
  return stored.retiredAt === null ? null : ("identity-retired" as const);
};

/**
 * What holds a stored row off, the stricter reason first: it was removed
 * (`removedRowKindOf`), a newer reading than this one wrote it, or another
 * writer has not settled it yet.
 */
const heldRowKindOf = (
  stored: StoredRow,
  { row, parseProof }: ReadingRecord,
): HeldStoredKind | null => {
  const removed = removedRowKindOf(stored);
  if (removed !== null) {
    return removed;
  }
  const storedSnapshot = snapshotOf(stored.metadata);
  const snapshot = snapshotOf(row.metadata);
  if (
    (stored.parserVersion ?? 0) > row.parserVersion ||
    (stored.sharedTextRuleEpoch ?? SHARED_TEXT_RULE_BASELINE_EPOCH) >
      sharedTextRuleEpoch(parseProof.sharedTextRuleVersions) ||
    // ISO days, which order as text.
    (storedSnapshot !== null &&
      (snapshot === null || storedSnapshot > snapshot))
  ) {
    return "newer-stored";
  }
  return stored.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED
    ? null
    : "upload-pending";
};

/** Whether an older parser, or older shared text rules, read the stored row. */
const readByOlderParser = (
  stored: StoredRow,
  { row, parseProof }: ReadingRecord,
): boolean =>
  (stored.parserVersion ?? 0) < row.parserVersion ||
  (stored.sharedTextRuleEpoch ?? SHARED_TEXT_RULE_BASELINE_EPOCH) <
    sharedTextRuleEpoch(parseProof.sharedTextRuleVersions);

/**
 * A replacement keeps no file readers refuse: its decision is staged anew.
 * One question for the whole chunk, whose answer stands until commit under
 * the decisions' row locks (`readCorpusCopyServiceTx` says why).
 */
const withoutRefusedFilesTx = async (
  tx: Transaction,
  replaceable: readonly PlannedReplacement[],
): Promise<PlannedReplacement[]> => {
  const addressesOf = ({ reusableFiles }: PlannedReplacement): string[] =>
    reusableFiles === null
      ? []
      : [
          reusableFiles.written.textKey,
          reusableFiles.written.sectionsKey,
          reusableFiles.written.astKey,
          reusableFiles.sourceRawS3Key,
        ];
  const refused = await corpusTombstoneReaderForTx(tx)(
    replaceable.flatMap(addressesOf),
  );
  return replaceable.map((plan) =>
    addressesOf(plan).some((address) => refused.has(address))
      ? { ...plan, reusableFiles: null }
      : plan,
  );
};

/** Why a record with no row under its own publisher id is left alone. */
const unstoredKindOf = (
  exception: BulkPrecheck["exceptions"][number] | undefined,
): HeldStoredKind => {
  if (exception === undefined) {
    return "not-stored";
  }
  switch (exception.kind) {
    // Stored under another of its publisher's ids.
    case "stored":
    case "redacted":
    case "identity-reserved":
    case "identity-retired":
    case "identity-legacy":
      return exception.kind;
    // Nothing is stored; an insert could not have taken it either.
    case "slugs-exhausted":
    case "field-overlong":
      return "not-stored";
    default:
      exception satisfies never;
      return panic("Unhandled bulk load pre-check exception");
  }
};

/**
 * Decide for each record of a chunk whether the decision stored for it is
 * replaced, already holds what the record states, or is left alone, and why.
 *
 * A stored decision is replaced when the canonical hash of everything its
 * parser stores differs from the record's (`compareStoredContent`), or when
 * an older parser wrote it. A record with no stored decision is never
 * inserted: it is an exception. The insert's own pre-check runs first, over
 * the same records, so both modes refuse the same chunks and read a
 * publisher document's identity alike.
 *
 * Read-only. The loader runs it before a chunk outside any lock and again in
 * the chunk's gate transaction with `lock`, which takes the decision rows
 * before it reads them, so its answer holds until commit. Their neighbours
 * are taken with them: a replacement may change the country or date the
 * citation statistics count a decision by.
 */
export const precheckReplaceChunkTx = async (
  tx: Transaction,
  {
    sourceId,
    adapterKey,
    jurisdiction,
    records,
    lock,
    grant,
  }: {
    sourceId: SafeId<"caseLawSource">;
    adapterKey: string;
    jurisdiction: string;
    records: readonly ReplaceChunkRecord[];
    lock: boolean;
    grant: ChunkGrant;
  },
): Promise<Result<ReplacePrecheck, BulkLoadRefusedError>> => {
  const identities = await precheckBulkChunkTx(tx, {
    sourceId,
    adapterKey,
    jurisdiction,
    records,
    grant,
  });
  if (identities.isErr()) {
    return Result.err(identities.error);
  }
  if (records.length === 0) {
    return Result.ok({ replaceable: [], unchanged: [], exceptions: [] });
  }
  const unstored = new Map(
    identities.value.exceptions.map((exception) => [exception.line, exception]),
  );
  const decisionIds = (
    await tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          inArray(
            caseLawDecisions.sourceDocumentId,
            records.map(({ record }) => record.sourceDocumentId),
          ),
        ),
      )
  ).map(({ id }) => id);
  if (lock) {
    await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds });
  }
  const stored = new Map(
    (await readStoredRowsTx(tx, decisionIds, grant)).map((row) => [
      row.sourceDocumentId,
      row,
    ]),
  );
  const satellitesOf = await readStoredSatellitesTx(tx, decisionIds, grant);
  const replaceable: PlannedReplacement[] = [];
  const unchanged: number[] = [];
  const exceptions: ReplacePrecheckException[] = [];
  for (const { line, record, writes } of records) {
    const { sourceDocumentId, payload } = record;
    if (payload.type === "inline") {
      return Result.err(
        new BulkLoadRefusedError({
          refusal: { type: "raw-unpackable", reason: "no-document" },
          message: `Line ${line} has no document, so its raw envelope has no pack to ride in`,
        }),
      );
    }
    const row = stored.get(sourceDocumentId);
    if (row === undefined) {
      const kind = unstoredKindOf(unstored.get(line));
      exceptions.push({ line, sourceDocumentId, kind });
      continue;
    }
    const held = heldRowKindOf(row, record);
    if (held !== null) {
      exceptions.push({ line, sourceDocumentId, kind: held });
      continue;
    }
    const overflows = bulkRecordOverflows(record);
    if (overflows.length > 0) {
      exceptions.push({
        line,
        sourceDocumentId,
        kind: "field-overlong",
        overflows,
      });
      continue;
    }
    const compared = compareStoredContent({
      decisionId: row.id,
      stored: row,
      satellites: satellitesOf(row.id),
      record,
      writes,
      contentHash: payload.contentHash,
    });
    const contentDiffers = compared.storedHash !== compared.incomingHash;
    if (!contentDiffers && !readByOlderParser(row, record)) {
      unchanged.push(line);
      continue;
    }
    replaceable.push({
      line,
      sourceDocumentId,
      decisionId: row.id,
      change: contentDiffers ? "content" : "parser-version",
      incomingHash: compared.incomingHash,
      generation: row.generation,
      reusableFiles: reusableFilesOf(row, record),
      storedContentHash: row.contentHash,
      documentDiffers: row.contentHash !== payload.contentHash,
      storedFulltextBytes: row.fulltextBytes,
      identifiersDiffer: compared.identifiersDiffer,
      judgesDiffer: compared.judgesDiffer,
      courtDiffers:
        row.court !== record.row.court || row.country !== record.row.country,
    });
  }
  return Result.ok({
    replaceable: await withoutRefusedFilesTx(tx, replaceable),
    unchanged,
    exceptions,
  });
};
