import { panic } from "better-result";

import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import {
  cancelCaseLawCorpusUploadIntents,
  claimStagedCaseLawCorpusUploadsTx,
  releaseCaseLawCorpusUploadIntentsTx,
  settleClaimedCaseLawCorpusUploadsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import type { StagedCorpusUploadClaim } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import type { StagedCorpusWrite } from "@/api/lib/legal-search/corpus-pack-batch";
import {
  corpusMirrorColumns,
  corpusPayloadDisposition,
  fulltextBytesOf,
  TRIMMED_CORPUS_PAYLOAD_COLUMNS,
} from "@/api/lib/legal-search/corpus-storage";
import type {
  CorpusPayloadColumns,
  WriteCorpusResult,
} from "@/api/lib/legal-search/corpus-storage";

type CaseLawDecisionInsert = typeof caseLawDecisions.$inferInsert;

/** The parse proof a settled row carries: what its payload was parsed from. */
export type SettledDecisionProof = Pick<
  CaseLawDecisionInsert,
  | "parsedSourceHash"
  | "parsedSourceHashVersion"
  | "parsedSourceRawS3Key"
  | "sharedTextRuleEpoch"
  | "sharedTextRuleVersions"
  | "sharedTextRuleEvidence"
>;

/**
 * The columns a settled row's writer derives, never its caller: the payload,
 * the corpus mirror, the parse proof and the projection epoch.
 */
type SettledDecisionColumn =
  | keyof CorpusPayloadColumns
  | "corpusMirrorStatus"
  | "textS3Key"
  | "normalizedS3Key"
  | "astS3Key"
  | "contentHash"
  | "fulltextBytes"
  | keyof SettledDecisionProof
  | "projectionEpoch";

type SettledColumnsOptions = {
  /** The payloads the row points at, or null when it carries no document. */
  written: WriteCorpusResult | null;
  /** The UTF-8 size of the full text, wherever it is stored (`fulltextBytesOf`). */
  fulltextBytes: number | null;
  mode: CorpusStorageMode;
  proof: SettledDecisionProof | null;
  /** Inserted under its source's projection lock: its first reconciliation is this one. */
  projectedAtInsert: boolean;
};

/**
 * The columns that make a new row settled at its insert, over its payload
 * columns: the mirror pointing at the durable payloads, the payload columns
 * as the storage mode leaves them once those payloads are durable, the parse
 * proof, and the projection epoch. Every settled insert takes them from here,
 * one row or a chunk, so the two cannot drift.
 */
export const settledDecisionColumns = ({
  written,
  fulltextBytes,
  mode,
  proof,
  projectedAtInsert,
}: SettledColumnsOptions) => ({
  ...(corpusPayloadDisposition({ mode, written }) === "trim"
    ? TRIMMED_CORPUS_PAYLOAD_COLUMNS
    : {}),
  ...corpusMirrorColumns({
    status: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
    written,
    fulltextBytes,
  }),
  ...proof,
  // A new subject's first reconciliation moves it from 0 to 1
  // (`reconcileProjectionPlan`); starting there leaves that reconciliation
  // nothing to write back to the row.
  ...(projectedAtInsert ? { projectionEpoch: 1n } : {}),
});

/** Where a settled row's payload lives. */
export type SettledDecisionCorpus =
  /** In the pack the stage transferred under a reservation it still holds. */
  | { type: "staged"; staged: StagedCorpusWrite }
  /** Only in the row: a decision with no document stores nothing else. */
  | { type: "inline" };

export type SettledDecisionRow = {
  /** Every column but those the writer derives (`SettledDecisionColumn`). */
  row: Omit<CaseLawDecisionInsert, SettledDecisionColumn | "id"> & {
    id: SafeId<"caseLawDecision">;
  };
  payload: CorpusPayloadColumns;
  corpus: SettledDecisionCorpus;
  proof: SettledDecisionProof | null;
};

export type SettledDecisionDecline = {
  decisionId: SafeId<"caseLawDecision">;
  /**
   * `conflict`: a row already holds one of its unique keys; its reservation
   * goes to cleanup at lease end. `reservation-lapsed`: cleanup took its
   * reservation first; a later attempt reserves and transfers again.
   */
  reason: "conflict" | "reservation-lapsed";
};

export type WriteSettledDecisionsResult = {
  /** In input order. */
  inserted: SafeId<"caseLawDecision">[];
  /** In input order; nothing of theirs was written. */
  declined: SettledDecisionDecline[];
};

const stagedClaim = ({
  row,
  corpus,
}: SettledDecisionRow): StagedCorpusUploadClaim | null =>
  corpus.type === "staged"
    ? {
        decisionId: row.id,
        intentId: corpus.staged.intentId,
        written: corpus.staged.written,
      }
    : null;

const settledRowValues = (
  { row, payload, corpus, proof }: SettledDecisionRow,
  mode: CorpusStorageMode,
) => ({
  ...row,
  ...payload,
  ...settledDecisionColumns({
    written: corpus.type === "staged" ? corpus.staged.written : null,
    fulltextBytes:
      corpus.type === "staged"
        ? corpus.staged.fulltextBytes
        : fulltextBytesOf(payload.fulltext),
    mode,
    proof,
    projectedAtInsert: false,
  }),
});

/**
 * Insert new decisions settled, set-based, in the caller's exclusive graph
 * transaction: one statement claims the staged reservations, one inserts the
 * rows, one records their pack references and one retires the reservations,
 * whatever the number of rows.
 *
 * A row whose reservation lapsed to cleanup is not written. A row that meets
 * a unique key already held is not written either (`ON CONFLICT DO NOTHING`
 * with no arbiter, so any unique index declines it rather than failing the
 * chunk), and the reservation it claimed goes to cleanup at lease end. No
 * staged reservation stays active beside a row: the inserted rows' are gone
 * in this commit, the declined rows' were never claimed or are released, and
 * one another writer staged for a decision written inline is released before
 * the insert, as the one-row insert does.
 *
 * Rows are inserted at projection epoch 0 and no projection state is written:
 * the caller drains their projection after the commit, so it may only write
 * decisions no serving or rollback generation projects yet. Identifiers and
 * aliases are not written here.
 */
export const writeSettledDecisions = async ({
  tx,
  rows,
  mode,
}: {
  tx: CitationGraphTransaction<Transaction, "exclusive">;
  rows: readonly SettledDecisionRow[];
  mode: CorpusStorageMode;
}): Promise<WriteSettledDecisionsResult> => {
  if (new Set(rows.map(({ row }) => row.id)).size !== rows.length) {
    panic("A settled decision chunk names a decision twice");
  }
  const ordered = rows.toSorted((left, right) =>
    left.row.id < right.row.id ? -1 : 1,
  );
  const claimed = await claimStagedCaseLawCorpusUploadsTx(
    tx,
    ordered.flatMap((settled) => stagedClaim(settled) ?? []),
  );
  const writable = ordered.filter(
    ({ corpus }) =>
      corpus.type === "inline" || claimed.has(corpus.staged.intentId),
  );
  // A decision this chunk writes inline that another writer staged: its
  // reservation goes to cleanup, so it does not stay active beside the row.
  await cancelCaseLawCorpusUploadIntents({
    decisionIds: writable.flatMap(({ row, corpus }) =>
      corpus.type === "inline" ? [row.id] : [],
    ),
    tx,
    stagedOnly: true,
  });
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  const inserted = new Set(
    writable.length === 0
      ? []
      : (
          await tx
            .insert(caseLawDecisions)
            .values(writable.map((settled) => settledRowValues(settled, mode)))
            .onConflictDoNothing()
            .returning({ id: caseLawDecisions.id })
        ).map(({ id }) => id),
  );
  await settleClaimedCaseLawCorpusUploadsTx(
    tx,
    writable.flatMap((settled) =>
      inserted.has(settled.row.id) ? (stagedClaim(settled) ?? []) : [],
    ),
  );
  await releaseCaseLawCorpusUploadIntentsTx(
    tx,
    writable.flatMap((settled) =>
      inserted.has(settled.row.id)
        ? []
        : (stagedClaim(settled)?.intentId ?? []),
    ),
  );
  const writableIds = new Set(writable.map(({ row }) => row.id));
  return {
    inserted: rows.flatMap(({ row }) => (inserted.has(row.id) ? [row.id] : [])),
    declined: rows.flatMap(({ row }) =>
      inserted.has(row.id)
        ? []
        : [
            {
              decisionId: row.id,
              reason: writableIds.has(row.id)
                ? ("conflict" as const)
                : ("reservation-lapsed" as const),
            },
          ],
    ),
  };
};
