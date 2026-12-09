import { panic } from "better-result";
import { getColumns } from "drizzle-orm";

import { chunk as chunkItems } from "@stll/concurrency/chunk";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";

import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS,
  createCaseLawDecisionSlugCandidate,
} from "@/api/handlers/case-law/decisions/slug";
import {
  type DecisionDocketColumns,
  decisionDocketColumns,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import {
  cancelCaseLawCorpusUploadIntents,
  claimStagedCaseLawCorpusUploadsTx,
  releaseCaseLawCorpusUploadIntentsTx,
  settleClaimedCaseLawCorpusUploadsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import type { StagedCorpusUploadClaim } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  corpusContentHash,
  payloadCarriesDocument,
} from "@/api/lib/legal-search/corpus-content-hash";
import {
  type ActiveCorpusProjectionSourceLock,
  CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";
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

export type SettledDecisionRow = {
  /**
   * Every column but those the writer derives: `SettledDecisionColumn`, and
   * the docket columns, built from the reference (`decisionDocketColumns`).
   */
  row: Omit<
    CaseLawDecisionInsert,
    SettledDecisionColumn | keyof DecisionDocketColumns | "id" | "slug"
  > & {
    id: SafeId<"caseLawDecision">;
    sourceId: SafeId<"caseLawSource">;
    caseNumber: string;
    caseNumberType: DecisionPrimaryReferenceType;
  };
  /**
   * The row's slug ladder (`createCaseLawDecisionSlugCandidate`): the base
   * slug first, then candidates derived from `identity` (the publisher
   * identity), as the one-row insert allocates them.
   */
  slug: { base: string; identity: string };
  payload: CorpusPayloadColumns;
  /**
   * Where the payload lives: in the pack the stage transferred under a
   * reservation it still holds, or only in the row: a decision with no
   * document, or any decision in mode `off`. The writer panics on an inline
   * document another mode keeps outside the row.
   */
  corpus: { type: "staged"; staged: StagedCorpusWrite } | { type: "inline" };
  proof: SettledDecisionProof | null;
};

/**
 * The most rows one call inserts: one statement binds at most 65,535
 * parameters, and a row binds at most one per decision column.
 */
export const SETTLED_DECISION_CHUNK_MAX = Math.floor(
  65_535 / Object.keys(getColumns(caseLawDecisions)).length,
);

export type WriteSettledDecisionsResult = {
  /** In input order. */
  inserted: SafeId<"caseLawDecision">[];
  /** In input order; nothing of theirs was written. */
  declined: {
    decisionId: SafeId<"caseLawDecision">;
    /**
     * `conflict`: a row already holds its id or another unique key but its
     * slug, or every slug of its ladder; its reservation goes to cleanup at
     * lease end. `reservation-lapsed`: cleanup took its reservation or held
     * it at the claim; a later attempt reserves and transfers again once the
     * reservation is gone.
     */
    reason: "conflict" | "reservation-lapsed";
  }[];
};

/** A row's staged claim: none, or the one its stage reserved. */
const stagedClaims = ({
  row,
  corpus,
}: SettledDecisionRow): StagedCorpusUploadClaim[] =>
  corpus.type === "staged"
    ? [
        {
          decisionId: row.id,
          intentId: corpus.staged.intentId,
          written: corpus.staged.written,
        },
      ]
    : [];

/** The payload a write extension reads, as the one-row insert hands it over. */
const extensionPayload = ({
  payload,
  corpus,
}: Pick<SettledDecisionRow, "payload" | "corpus">) => {
  const text = {
    text: payload.fulltext,
    sections: payload.sections,
    ast: payload.documentAst,
  };
  return {
    ...text,
    contentHash:
      corpus.type === "staged"
        ? corpus.staged.written.contentHash
        : corpusContentHash(text),
  };
};

const settledRowValues = (
  { row, slug, payload, corpus, proof }: SettledDecisionRow,
  mode: CorpusStorageMode,
  projectedAtInsert: boolean,
  attempt: (typeof CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS)[number],
) => ({
  ...row,
  slug: createCaseLawDecisionSlugCandidate({
    baseSlug: slug.base,
    identity: slug.identity,
    attempt,
  }),
  ...decisionDocketColumns(row),
  ...payload,
  ...settledDecisionColumns({
    written: corpus.type === "staged" ? corpus.staged.written : null,
    fulltextBytes:
      corpus.type === "staged"
        ? corpus.staged.fulltextBytes
        : fulltextBytesOf(payload.fulltext),
    mode,
    proof,
    projectedAtInsert,
  }),
});

/**
 * Insert new decisions settled, set-based, in the caller's exclusive graph
 * transaction: one statement claims the staged reservations, one inserts the
 * rows (one more per slug attempt, for the rows whose slug was taken), one
 * records their pack references and one retires the reservations, whatever
 * the number of rows.
 *
 * A row whose reservation lapsed to cleanup is not written. A row whose slug
 * is taken takes the next of its ladder. A row that meets another unique key
 * already held is not written (`ON CONFLICT DO NOTHING` with no arbiter, so
 * any unique index declines it rather than failing the chunk), and the
 * reservation it claimed goes to cleanup at lease end. No
 * staged reservation stays active beside a row: the inserted rows' are gone
 * in this commit, the declined rows' were never claimed or are released, and
 * one another writer staged for a decision this chunk wrote inline is
 * released with it. A declined row touches no other writer's reservation.
 *
 * The chunk is one source's. Under that source's projection lock
 * (`lockActiveCorpusProjectionSourceByIdTx`, taken by the caller before this
 * call, as the one-row insert takes it) the rows go in at projection epoch 1
 * and their desired states are written in this transaction, in source
 * batches (`synchronizeLockedCaseLawProjectionBatchTx`), so a row commits
 * with a state in every active generation that routes it. With no lock (no
 * active projection) they go in at epoch 0 and no state is written.
 * Identifiers and aliases are the caller's, written in `dependents`, before
 * the states are derived.
 *
 * A declined row's claimed reservation is left to the lease-end cleanup,
 * which deletes its addresses, as the one-row insert leaves it. `signal`
 * ends the chunk's write extensions, as it ends the one-row insert's.
 */
export const writeSettledDecisions = async ({
  tx,
  sourceId,
  projectionLock,
  rows,
  mode,
  dependents,
  signal,
}: {
  tx: CitationGraphTransaction<Transaction, "exclusive">;
  /** The source every row belongs to. */
  sourceId: SafeId<"caseLawSource">;
  /** That source's projection lock, or null when no projection is active. */
  projectionLock: ActiveCorpusProjectionSourceLock | null;
  rows: readonly SettledDecisionRow[];
  mode: CorpusStorageMode;
  /**
   * Writes, in `tx`, what belongs to the inserted rows (ids in id order) and
   * their projection reads: identifiers, reviews, judges, citations. Runs
   * after the insert and before the write extensions and the desired
   * states, so the states see them.
   */
  dependents: (inserted: readonly SafeId<"caseLawDecision">[]) => Promise<void>;
  signal?: AbortSignal;
}): Promise<WriteSettledDecisionsResult> => {
  if (rows.length > SETTLED_DECISION_CHUNK_MAX) {
    panic(
      `A settled decision chunk of ${rows.length} rows exceeds ${SETTLED_DECISION_CHUNK_MAX}`,
    );
  }
  if (new Set(rows.map(({ row }) => row.id)).size !== rows.length) {
    panic("A settled decision chunk names a decision twice");
  }
  if (rows.some(({ row }) => row.sourceId !== sourceId)) {
    panic("A settled decision chunk names a decision of another source");
  }
  // Only the stage puts a document where this mode keeps it; inline, the
  // row would be settled with no object behind it (`planCorpusWrite`).
  if (
    mode !== "off" &&
    rows.some(
      ({ corpus, payload }) =>
        corpus.type === "inline" &&
        payloadCarriesDocument(extensionPayload({ payload, corpus })),
    )
  ) {
    panic(
      "A settled decision chunk writes a document inline that its mode stores outside the row",
    );
  }
  const ordered = rows.toSorted((left, right) =>
    left.row.id < right.row.id ? -1 : 1,
  );
  const claimed = await claimStagedCaseLawCorpusUploadsTx(
    tx,
    ordered.flatMap(stagedClaims),
  );
  const writable = ordered.filter(
    ({ corpus }) =>
      corpus.type === "inline" || claimed.has(corpus.staged.intentId),
  );
  // One statement per slug attempt, for the rows no earlier attempt placed:
  // a taken slug moves its row to the next candidate, as in the one-row
  // insert. A row held off by another unique key stays out through every
  // attempt and is declined.
  const inserted = new Set<SafeId<"caseLawDecision">>();
  for (const attempt of CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS) {
    const pending = writable.filter(({ row }) => !inserted.has(row.id));
    if (pending.length === 0) {
      break;
    }
    // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
    const placed = await tx
      .insert(caseLawDecisions)
      .values(
        pending.map((settled) =>
          settledRowValues(settled, mode, projectionLock !== null, attempt),
        ),
      )
      .onConflictDoNothing()
      .returning({ id: caseLawDecisions.id });
    for (const { id } of placed) {
      inserted.add(id);
    }
  }
  await settleClaimedCaseLawCorpusUploadsTx(
    tx,
    writable.flatMap((settled) =>
      inserted.has(settled.row.id) ? stagedClaims(settled) : [],
    ),
  );
  await releaseCaseLawCorpusUploadIntentsTx(
    tx,
    writable.flatMap((settled) =>
      inserted.has(settled.row.id)
        ? []
        : stagedClaims(settled).map(({ intentId }) => intentId),
    ),
  );
  // A decision this chunk wrote inline that another writer staged: its
  // reservation goes to cleanup, so it does not stay active beside the row.
  // Only once the row is in: a declined row's decision is still that
  // writer's to stage. The row is new in this statement, so every
  // reservation for it is a stage's.
  await cancelCaseLawCorpusUploadIntents({
    decisionIds: writable.flatMap(({ row, corpus }) =>
      corpus.type === "inline" && inserted.has(row.id) ? [row.id] : [],
    ),
    tx,
  });
  // What the new rows' projection reads beside the row (identifiers,
  // reviews, judges, citations), before anything reads them: the one-row
  // insert's order.
  await dependents(
    ordered.flatMap(({ row }) => (inserted.has(row.id) ? [row.id] : [])),
  );
  // Each new row, as every writer of a decision's payload hands it over.
  for (const settled of writable) {
    if (inserted.has(settled.row.id)) {
      await runDecisionWriteExtension(tx, settled.row.id, {
        payload: extensionPayload(settled),
        ...(signal === undefined ? {} : { signal }),
      });
    }
  }
  // Every new row's desired state, as the one-row insert writes its own
  // (`reconcileStableProjection`), a bounded source batch at a time.
  if (projectionLock !== null) {
    for (const decisionIds of chunkItems(
      ordered.flatMap(({ row }) => (inserted.has(row.id) ? [row.id] : [])),
      CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
    )) {
      await synchronizeLockedCaseLawProjectionBatchTx(tx, {
        lock: projectionLock,
        sourceId,
        decisionIds,
      });
    }
  }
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
