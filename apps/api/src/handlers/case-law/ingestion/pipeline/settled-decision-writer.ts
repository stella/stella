import { panic } from "better-result";
import { getColumns, inArray } from "drizzle-orm";

import { chunk as chunkItems } from "@stll/concurrency/chunk";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";

import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { retiredCaseLawSlugsTx } from "@/api/handlers/case-law/decisions/retired-slugs";
import {
  CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS,
  caseLawDecisionSlugLadder,
} from "@/api/handlers/case-law/decisions/slug";
import type { CaseLawDecisionSlugAllocationAttempt } from "@/api/handlers/case-law/decisions/slug";
import {
  type DecisionDocketColumns,
  decisionDocketColumns,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { writeDecisionResolution } from "@/api/lib/case-law/decision-resolution-write";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import {
  cancelCaseLawCorpusUploadIntents,
  claimStagedCaseLawCorpusUploadsTx,
  releaseCaseLawCorpusUploadIntentsTx,
  settleClaimedCaseLawCorpusUploadsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import type { StagedCorpusUploadClaim } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import {
  type ActiveCorpusProjectionSourceLock,
  CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";
import type { StagedCorpusWrite } from "@/api/lib/legal-search/corpus-pack-batch";
import { fulltextBytesOf } from "@/api/lib/legal-search/corpus-payload-frames";
import {
  corpusMirrorColumns,
  corpusPayloadDisposition,
  TRIMMED_CORPUS_PAYLOAD_COLUMNS,
} from "@/api/lib/legal-search/corpus-storage";
import type {
  CorpusPayloadColumns,
  WriteCorpusResult,
} from "@/api/lib/legal-search/corpus-storage";
import { payloadCarriesDocument } from "@/api/lib/legal-search/decision-body-state";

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
   * Every column but those the writer derives: `SettledDecisionColumn`, the
   * docket columns, built from the reference (`decisionDocketColumns`), and
   * the slug, allocated from the case number and storage identity
   * (`caseLawDecisionSlugLadder`) as for every new decision.
   */
  row: Omit<
    CaseLawDecisionInsert,
    SettledDecisionColumn | keyof DecisionDocketColumns | "id" | "slug"
  > & {
    id: SafeId<"caseLawDecision">;
    sourceId: SafeId<"caseLawSource">;
    /** The publisher's document: a chunk writes only decisions keyed by one. */
    sourceDocumentId: string;
    caseNumber: string;
    caseNumberType: DecisionPrimaryReferenceType;
  };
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
     * `row-exists`: the decision's row is already in. `identity-held`:
     * another decision holds its publisher document or fallback identity;
     * write this observation to that decision instead. `slugs-exhausted`:
     * every slug of its ladder is taken. Each of the three sends its claimed
     * reservation to cleanup at lease end. `reservation-lapsed`: cleanup took
     * its reservation or held it at the claim; a later attempt reserves and
     * transfers again once the reservation is gone.
     */
    reason:
      "row-exists" | "identity-held" | "slugs-exhausted" | "reservation-lapsed";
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

/** Hand each written row over, as every writer of a decision's payload does. */
export const extendWrittenDecisions = async (
  tx: CitationGraphTransaction<Transaction, "exclusive">,
  written: readonly {
    decisionId: SafeId<"caseLawDecision">;
    payload: ReturnType<typeof extensionPayload>;
  }[],
  signal: AbortSignal | undefined,
): Promise<void> => {
  for (const { decisionId, payload } of written) {
    // db-await-in-loop: the write extension contract takes one decision per call, each under its own savepoint and deadline.
    await runDecisionWriteExtension(tx, decisionId, {
      payload,
      ...(signal === undefined ? {} : { signal }),
    });
  }
};

/** The slug a row asks for at one attempt of its ladder. */
const slugAt = (
  { row }: SettledDecisionRow,
  attempt: CaseLawDecisionSlugAllocationAttempt,
): string =>
  caseLawDecisionSlugLadder({
    sourceId: row.sourceId,
    caseNumber: row.caseNumber,
    identity: { type: "document", sourceDocumentId: row.sourceDocumentId },
  })(attempt);

const settledRowValues = (
  settled: SettledDecisionRow,
  mode: CorpusStorageMode,
  projectedAtInsert: boolean,
  attempt: CaseLawDecisionSlugAllocationAttempt,
) => {
  const { row, payload, corpus, proof } = settled;
  return {
    ...row,
    slug: slugAt(settled, attempt),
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
  };
};

type LadderDeclineReason = Exclude<
  WriteSettledDecisionsResult["declined"][number]["reason"],
  "reservation-lapsed"
>;

/**
 * What held each row the ladder left unplaced off, in two statements for
 * all of them. A slug counts as taken at an attempt when another decision
 * gave it up, or when a row holds it, unless only a row this chunk placed at
 * a later attempt holds it, as the attempt itself saw it.
 * A row that found its slug taken at every attempt exhausted its ladder;
 * any other met another unique key: its own row, or another decision's
 * identity.
 */
const declinedLadderReasonsTx = async (
  tx: Transaction,
  unplaced: readonly SettledDecisionRow[],
  placedAt: ReadonlyMap<
    SafeId<"caseLawDecision">,
    CaseLawDecisionSlugAllocationAttempt
  >,
  retired: ReadonlySet<string>,
): Promise<Map<SafeId<"caseLawDecision">, LadderDeclineReason>> => {
  if (unplaced.length === 0) {
    return new Map();
  }
  const candidates = unplaced.flatMap((settled) =>
    CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.map((attempt) =>
      slugAt(settled, attempt),
    ),
  );
  const held = await tx
    .select({ id: caseLawDecisions.id, slug: caseLawDecisions.slug })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.slug, [...new Set(candidates)]));
  const holders = new Map(
    held.flatMap(({ id, slug }) =>
      slug === null ? [] : [[slug, id] as const],
    ),
  );
  const existing = new Set(
    (
      await tx
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          inArray(
            caseLawDecisions.id,
            unplaced.map(({ row }) => row.id),
          ),
        )
    ).map(({ id }) => id),
  );
  const takenAt = (
    settled: SettledDecisionRow,
    attempt: CaseLawDecisionSlugAllocationAttempt,
  ) => {
    const slug = slugAt(settled, attempt);
    if (retired.has(slug)) {
      return true;
    }
    const holder = holders.get(slug);
    if (holder === undefined) {
      return false;
    }
    const placed = placedAt.get(holder);
    return placed === undefined || placed <= attempt;
  };
  const reasonOf = (settled: SettledDecisionRow): LadderDeclineReason => {
    if (
      CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.every((attempt) =>
        takenAt(settled, attempt),
      )
    ) {
      return "slugs-exhausted";
    }
    return existing.has(settled.row.id) ? "row-exists" : "identity-held";
  };
  return new Map(
    unplaced.map((settled) => [settled.row.id, reasonOf(settled)] as const),
  );
};

/** The chunk's transaction inside its resolution write. */
type SettledRowsTransaction = DecisionResolutionWriteTransaction<
  CitationGraphTransaction<Transaction, "exclusive">
>;

/**
 * Insert the writable rows, one statement per slug attempt for every row no
 * earlier attempt placed: it moves to its next candidate, as in the one-row
 * insert. A row another unique key holds off is held off again at each
 * attempt, so what held each declined row off is read once, after the
 * ladder.
 */
const placeSettledRowsTx = async (
  tx: SettledRowsTransaction,
  {
    writable,
    mode,
    projected,
  }: {
    writable: readonly SettledDecisionRow[];
    mode: CorpusStorageMode;
    projected: boolean;
  },
): Promise<{
  inserted: ReadonlySet<SafeId<"caseLawDecision">>;
  declined: Map<SafeId<"caseLawDecision">, LadderDeclineReason>;
}> => {
  const placedAt = new Map<
    SafeId<"caseLawDecision">,
    CaseLawDecisionSlugAllocationAttempt
  >();
  // A slug another decision gave up holds no unique key, and the trigger's
  // refusal would fail the whole statement: a row skips it to its next
  // attempt instead.
  const retired = await retiredCaseLawSlugsTx(
    tx,
    writable.flatMap((settled) =>
      CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.map((attempt) =>
        slugAt(settled, attempt),
      ),
    ),
  );
  let pending = writable;
  for (const attempt of CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS) {
    const placing = pending.filter(
      (settled) => !retired.has(slugAt(settled, attempt)),
    );
    if (placing.length === 0) {
      continue;
    }
    // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
    const placed = await tx
      .insert(caseLawDecisions)
      .values(
        placing.map((settled) =>
          settledRowValues(settled, mode, projected, attempt),
        ),
      )
      .onConflictDoNothing()
      .returning({ id: caseLawDecisions.id });
    for (const { id } of placed) {
      placedAt.set(id, attempt);
    }
    pending = pending.filter(({ row }) => !placedAt.has(row.id));
  }
  return {
    inserted: new Set(placedAt.keys()),
    declined: await declinedLadderReasonsTx(tx, pending, placedAt, retired),
  };
};

/**
 * Retire the chunk's reservations: an inserted row's claimed one is settled,
 * a declined row's goes to cleanup at lease end, and one another writer
 * staged for a decision this chunk wrote inline goes to cleanup, so it does
 * not stay active beside the row. Only once the row is in: a declined row's
 * decision is still that writer's to stage. The row is new in this
 * statement, so every reservation for it is a stage's.
 */
const retireClaimedReservationsTx = async (
  tx: Transaction,
  writable: readonly SettledDecisionRow[],
  inserted: ReadonlySet<SafeId<"caseLawDecision">>,
): Promise<void> => {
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
  await cancelCaseLawCorpusUploadIntents({
    decisionIds: writable.flatMap(({ row, corpus }) =>
      corpus.type === "inline" && inserted.has(row.id) ? [row.id] : [],
    ),
    tx,
  });
};

/**
 * Insert new decisions settled, set-based, in the caller's exclusive graph
 * transaction: one statement claims the staged reservations, one inserts the
 * rows (one more per slug attempt, for the rows still unplaced), one
 * records their pack references and one retires the reservations, whatever
 * the number of rows.
 *
 * The rows and their identifiers are written inside `writeDecisionResolution`
 * for the whole chunk: one resolution snapshot before and one after, then
 * one invalidation for every new decision, as each one-row insert gets: the
 * new keys and identifiers are queued in the same transaction. The drains
 * own the citations those keys reach.
 *
 * A row whose reservation lapsed to cleanup is not written. A row whose slug
 * is taken takes the next of its ladder, in a further statement for the
 * unplaced rows only. A row that meets another unique key already held (its id, its
 * publisher document, its fallback identity) is not written, nor is one
 * whose every slug is taken: `ON CONFLICT DO NOTHING` with no arbiter
 * declines it rather than failing the chunk, the result says which, and the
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
   * Writes, in the resolution write's transaction it is handed, what belongs
   * to the inserted rows (ids in id order) and their projection reads:
   * identifiers, reviews, judges, citations. Runs after the insert and
   * before the invalidation, the write extensions and the desired states, so
   * all of them see it.
   */
  dependents: (
    tx: SettledRowsTransaction,
    inserted: readonly SafeId<"caseLawDecision">[],
  ) => Promise<void>;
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
  if (
    new Set(rows.map(({ row }) => row.sourceDocumentId)).size !== rows.length
  ) {
    panic("A settled decision chunk names a publisher document twice");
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
  // The rows and what they answer under (their identifiers, written in
  // `dependents`) arrive under the resolution write, as the one-row insert's
  // do: one snapshot before and one after for the whole chunk, then one
  // invalidation for all of it.
  const {
    value: { inserted, declined },
  } = await writeDecisionResolution(
    tx,
    writable.map(({ row }) => row.id),
    async (rowTx) => {
      const ladder = await placeSettledRowsTx(rowTx, {
        writable,
        mode,
        projected: projectionLock !== null,
      });
      await retireClaimedReservationsTx(rowTx, writable, ladder.inserted);
      // What the new rows' projection reads beside the row (identifiers,
      // reviews, judges, citations), before anything reads them: the
      // one-row insert's order.
      await dependents(
        rowTx,
        ordered.flatMap(({ row }) =>
          ladder.inserted.has(row.id) ? [row.id] : [],
        ),
      );
      return { value: ladder, written: ladder.inserted };
    },
    // Rows are only inserted: one already stored is declined.
    { countedInputs: "kept" },
  );
  await extendWrittenDecisions(
    tx,
    writable.flatMap((settled) =>
      inserted.has(settled.row.id)
        ? [{ decisionId: settled.row.id, payload: extensionPayload(settled) }]
        : [],
    ),
    signal,
  );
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
  const declinedFor = (
    decisionId: SafeId<"caseLawDecision">,
  ): WriteSettledDecisionsResult["declined"][number]["reason"] => {
    if (!writableIds.has(decisionId)) {
      return "reservation-lapsed";
    }
    return declined.get(decisionId) ?? panic("A declined row has no reason");
  };
  return {
    inserted: rows.flatMap(({ row }) => (inserted.has(row.id) ? [row.id] : [])),
    declined: rows.flatMap(({ row }) =>
      inserted.has(row.id)
        ? []
        : [{ decisionId: row.id, reason: declinedFor(row.id) }],
    ),
  };
};
