import { panic, Result } from "better-result";
import { and, eq, inArray, isNotNull } from "drizzle-orm";

import {
  CASE_LAW_DECISIONS_SLUG_UIDX,
  CASE_LAW_DECISIONS_SOURCE_DOCUMENT_IDX,
  FALLBACK_DECISION_UNIQUE_INDEXES,
  onlineUniqueIndexTarget,
} from "@/api/db/online-unique-indexes";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisionFallbackIdentities,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { refreshHostDecisionIdentifiersTx } from "@/api/handlers/case-law/decision-identifier-claims-persistence";
import {
  CASE_LAW_DECISION_RETIRED_SLUGS_PKEY,
  CaseLawSlugsExhaustedError,
  retiredCaseLawSlugsTx,
} from "@/api/handlers/case-law/decisions/retired-slugs";
import {
  CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS,
  caseLawDecisionSlugLadder,
} from "@/api/handlers/case-law/decisions/slug";
import { refreshCaseLawDecisionSlugTx } from "@/api/handlers/case-law/decisions/slug-backfill";
import { lockRetainedFailureEvidenceForDecisionWrite } from "@/api/handlers/case-law/ingestion/failure-evidence-retry-store";
import { writeDecisionCitations } from "@/api/handlers/case-law/ingestion/pipeline/citations";
import {
  EXISTING_ROW_CHANGED,
  findFallbackDecisionTx,
  lockSourceIdentitiesTx,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { writeDecisionMassime } from "@/api/handlers/case-law/ingestion/pipeline/decision-massime";
import {
  admitReplacementTx,
  settleReplacementTx,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-reread";
import { writeDecisionReviews } from "@/api/handlers/case-law/ingestion/pipeline/decision-reviews";
import { newDecisionRowColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-columns";
import {
  parsedGenerationProofColumns,
  reconcileStableProjection,
  recordParsedGenerationTx,
  writeDecisionJudges,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import type {
  DecisionRowWrite,
  StagedCorpusClaim,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import {
  describeRowUpdateTx,
  finishRefreshedRowTx,
  lockRefreshedStatisticsTx,
  lostRowWriteStatus,
  readDocumentlessPayloadStateTx,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-row-update";
import {
  clearUnreadDetailEvidenceTx,
  supersedableUnreadDetailTx,
  type UnreadDetailFence,
} from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence-persistence";
import {
  admitDecisionRowWrite,
  matchHostDecisionsTx,
  persistOwnCollectionPartTx,
} from "@/api/handlers/case-law/ingestion/pipeline/held-decision-attachment";
import { settledDecisionColumns } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import { DECISION_ROW_WRITE_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { DecisionRowWriteStatus } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { CASE_LAW_REVIEW_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/review-outcomes";
import {
  detachSupplementsLeftOut,
  lockSupplementTarget,
  markSupplementsMerged,
  sameSupplementVersions,
  selectComposableSupplements,
} from "@/api/handlers/case-law/ingestion/supplement-composition";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { DECISION_IDENTIFIER_CLAIM } from "@/api/lib/case-law/decision-identifier-claims";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import {
  decisionFallbackState,
  decisionStorageLockKeys,
} from "@/api/lib/case-law/fallback-decision-identity";
import {
  lockCaseLawFallbackIdentities,
  lockCaseLawSourceRows,
} from "@/api/lib/db/aggregate-lock";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import {
  cancelCaseLawCorpusUploadIntents,
  claimStagedCaseLawCorpusUploadsTx,
  giveUpWithdrawnCorpusCopyTx,
  movedPackDecisionIds,
  packPointerChange,
  recordCorpusPackRefsTx,
  settleClaimedCaseLawCorpusUploadsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import type { ActiveCorpusProjectionSourceLock } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { lockActiveCorpusProjectionSourceByIdTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { releaseWithdrawalHoldsAtTx } from "@/api/lib/legal-search/withdrawal-hold-store";
import { logger } from "@/api/lib/observability/logger";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";

import { replacementProof } from "../reread-proof";

/**
 * The columns of a row inserted already settled: the pointers to its staged
 * payloads, the payload columns as the storage mode leaves them once those
 * payloads are durable, the parse proof, and the projection epoch the
 * reconciliation in the same transaction gives a new subject. Written once
 * here, so the row never takes a second version to say any of them.
 *
 * Only a `StagedCorpusWrite` produces these columns, and only the
 * batch's stage, after its pack landed under a reservation, makes one.
 */
const settledInsertColumns = (
  write: DecisionRowWrite,
  { staged, mode, projectedAtInsert }: StagedCorpusClaim,
) =>
  settledDecisionColumns({
    written: staged.written,
    fulltextBytes: staged.fulltextBytes,
    mode,
    proof: parsedGenerationProofColumns(write),
    projectedAtInsert,
  });

/**
 * Claim this insert's staged reservation while it is still active, so the
 * row is inserted settled (`insertedRowValues` reads the claim). A
 * reservation that lapsed to cleanup leaves the claim unset, and the row is
 * then inserted pending with its payload, as without the stage.
 */
const claimStagedCorpusTx = async (
  tx: Transaction,
  write: DecisionRowWrite,
  projectionLock: ActiveCorpusProjectionSourceLock | null,
): Promise<void> => {
  const claim = write.stagedCorpus;
  if (claim === undefined) {
    return;
  }
  claim.settledAtInsert = (
    await claimStagedCaseLawCorpusUploadsTx(tx, [
      {
        decisionId: write.decisionId,
        intentId: claim.staged.intentId,
        written: claim.staged.written,
      },
    ])
  ).has(claim.staged.intentId);
  claim.projectedAtInsert = claim.settledAtInsert && projectionLock !== null;
};

/** Only an insert claims a staged payload, and only in the attempt it runs in. */
const unclaimStagedCorpus = (write: DecisionRowWrite): void => {
  if (write.stagedCorpus !== undefined) {
    write.stagedCorpus.settledAtInsert = false;
    write.stagedCorpus.projectedAtInsert = false;
  }
};

/**
 * Insert a new decision's row: settled, when its staged payload is still
 * reserved for it, the reservation then giving way to the row's pack
 * references in the same commit; pending with its payload otherwise.
 *
 * Either way no staged reservation for the decision stays active beside the
 * row: one another writer staged (this write found it busy and went
 * unstaged), or this write's own when cleanup held it at the claim and then
 * let it go, is released before the insert. A writer still transferring for
 * it finds it lapsed at its claim and writes the row's existing path. Only
 * while the decision has no committed row: one that does is not new after
 * all, its insert fails on the row, and its reservations are that row's own.
 */
const insertNewDecisionRowTx = async (
  tx: DecisionResolutionWriteTransaction<CitationGraphTransaction<Transaction>>,
  write: DecisionRowWrite,
  slugLadder: DecisionSlugLadder,
  projectionLock: ActiveCorpusProjectionSourceLock | null,
): Promise<SafeId<"caseLawDecision">> => {
  await claimStagedCorpusTx(tx, write, projectionLock);
  if (write.stagedCorpus?.settledAtInsert !== true) {
    await cancelCaseLawCorpusUploadIntents({
      decisionIds: [write.decisionId],
      tx,
      stagedOnly: true,
    });
  }
  const insertedId = await insertDecisionRowTx(tx, write, slugLadder);
  const claim = write.stagedCorpus;
  if (claim?.settledAtInsert === true) {
    await settleClaimedCaseLawCorpusUploadsTx(tx, [
      {
        decisionId: insertedId,
        intentId: claim.staged.intentId,
        written: claim.staged.written,
      },
    ]);
  }
  return insertedId;
};

/**
 * The row a decision nothing stored yet is inserted as: settled, when the
 * insert claimed its staged payloads (`claimStagedCorpusTx`).
 */
const insertedRowValues = (write: DecisionRowWrite, slug: string) => {
  const {
    decisionId,
    sourceId,
    observedAt,
    observationOrder,
    plan: { payloadColumns, reviews },
    rawArtifact: { sourceRawS3Key },
    stagedCorpus,
  } = write;
  return {
    ...newDecisionRowColumns(write),
    id: decisionId,
    sourceId,
    slug,
    ...payloadColumns,
    sourceRaw: null,
    sourceRawS3Key,
    sourceObservedAt: observedAt,
    sourceObservationOrder: observationOrder,
    // What `writeDecisionReviews` stamps on a decision whose reviews it
    // writes, in the same transaction; written here, so that stamp finds the
    // row already holding it and takes no second version.
    reviewExtractionVersion:
      reviews !== null ? CASE_LAW_REVIEW_EXTRACTION_VERSION : null,
    ...(stagedCorpus?.settledAtInsert === true
      ? settledInsertColumns(write, stagedCorpus)
      : {}),
  };
};

type SlugAllocationAttempt =
  (typeof CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS)[number];

/** A new decision's slug for each allocation attempt, base slug first. */
type DecisionSlugLadder = (attempt: SlugAllocationAttempt) => string;

/**
 * Insert a new decision's row under the first slug of its ladder the slug
 * index does not already hold and no decision gave up, in the row write's
 * transaction.
 *
 * A taken candidate is skipped by `ON CONFLICT DO NOTHING` whose target is
 * the slug index alone (its column and its partial predicate), so the
 * transaction moves on to the next candidate instead of aborting. A conflict
 * on any other unique index, such as the row id or the publisher identity,
 * still raises. The last candidate is inserted without the clause, so a
 * ladder with every candidate held ends in `CaseLawSlugsExhaustedError`,
 * terminal. The trigger refusing a slug retired after the read is a race,
 * left to the caller's retry: that retry reads the slug as retired, and
 * succeeds or meets the exhaustion.
 */
const insertDecisionRowTx = async (
  tx: DecisionResolutionWriteTransaction<CitationGraphTransaction<Transaction>>,
  write: DecisionRowWrite,
  slugLadder: DecisionSlugLadder,
): Promise<SafeId<"caseLawDecision">> => {
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  const retired = await retiredCaseLawSlugsTx(
    tx,
    CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.map(slugLadder),
  );
  const open = CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.filter(
    (attempt) => !retired.has(slugLadder(attempt)),
  );
  const finalAttempt = open.at(-1);
  if (finalAttempt === undefined) {
    throw new CaseLawSlugsExhaustedError({
      message:
        "Every slug candidate of a new case-law decision is retired by another decision",
    });
  }
  for (const attempt of CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS) {
    if (!open.includes(attempt)) {
      continue;
    }
    if (attempt === finalAttempt) {
      break;
    }
    const [decisionRow] = await tx
      .insert(caseLawDecisions)
      .values(insertedRowValues(write, slugLadder(attempt)))
      // The slug index is `(slug) WHERE slug IS NOT NULL`; the predicate
      // lets Postgres infer it as the only arbiter.
      .onConflictDoNothing({
        target: onlineUniqueIndexTarget(
          CASE_LAW_DECISIONS_SLUG_UIDX,
          caseLawDecisions,
        ),
        where: isNotNull(caseLawDecisions.slug),
      })
      .returning({ id: caseLawDecisions.id });
    if (decisionRow) {
      return decisionRow.id;
    }
  }
  const [decisionRow] = await tx
    .insert(caseLawDecisions)
    .values(insertedRowValues(write, slugLadder(finalAttempt)))
    .returning({ id: caseLawDecisions.id })
    .catch((error: unknown) => {
      // A slug retired after the read above is a race the retry reads.
      if (
        isPgConstraintError(
          error,
          PG_ERROR.UNIQUE_VIOLATION,
          CASE_LAW_DECISIONS_SLUG_UIDX,
        )
      ) {
        throw new CaseLawSlugsExhaustedError({
          message: "Every slug candidate of a new case-law decision is held",
          cause: error,
        });
      }
      throw error;
    });
  if (!decisionRow) {
    panic("Failed to insert decision: no row returned");
  }
  return decisionRow.id;
};

/** A new decision's row, aliases, merged supplements and identifiers. */
const insertDecisionRowsTx = async (
  tx: DecisionResolutionWriteTransaction<CitationGraphTransaction<Transaction>>,
  write: DecisionRowWrite,
  slugLadder: DecisionSlugLadder,
  projectionLock: ActiveCorpusProjectionSourceLock | null,
): Promise<SafeId<"caseLawDecision">> => {
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  const { sourceId, composedSupplements } = write;
  const id = await insertNewDecisionRowTx(
    tx,
    write,
    slugLadder,
    projectionLock,
  );
  const insertedAliases = fallbackAliasRows(write, id);
  if (insertedAliases.length > 0) {
    await tx
      .insert(caseLawDecisionFallbackIdentities)
      .values(insertedAliases)
      .onConflictDoNothing();
    await confirmFallbackAliasOwnersTx(tx, insertedAliases);
  }
  if (composedSupplements.length > 0) {
    await markSupplementsMerged(tx, {
      sourceId,
      decisionId: id,
      supplements: composedSupplements,
    });
  }
  await tx
    .insert(caseLawDecisionIdentifiers)
    .values(insertedIdentifierRows(id, write.plan.identifierRows));
  return id;
};

type RowUpdate = Pick<
  Awaited<ReturnType<typeof describeRowUpdateTx>>,
  | "set"
  | "where"
  | "replacedState"
  | "staleDatePolicyBasis"
  | "endsWithdrawalAt"
  | "withdrawnCopy"
>;

/**
 * A stored decision's own rows from this write: the row, its aliases,
 * merged supplements, identifiers and judges. A status ends the write; null
 * carries on to its citations.
 */
const refreshDecisionRowTx = async (
  tx: DecisionResolutionWriteTransaction<CitationGraphTransaction<Transaction>>,
  write: DecisionRowWrite,
  {
    existing,
    update: {
      replacedState,
      set,
      where,
      staleDatePolicyBasis,
      endsWithdrawalAt,
      withdrawnCopy,
    },
    payloadNeedsGuard,
    projectionLock,
  }: {
    existing: NonNullable<DecisionRowWrite["existing"]>;
    update: RowUpdate;
    payloadNeedsGuard: boolean;
    projectionLock: ActiveCorpusProjectionSourceLock | null;
  },
): Promise<DecisionRowWriteStatus | null> => {
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  const {
    sourceId,
    composition,
    composedSupplements,
    shape: { preservesExistingDetail },
    plan: { payloadColumns, replacedBlockAnchors, storedPayloadUnchanged },
    inputProvenance,
  } = write;
  // A stale date basis takes the same path as an update that matched no row.
  const updated = staleDatePolicyBasis
    ? []
    : await tx
        .update(caseLawDecisions)
        .set(set)
        .where(where)
        .returning({
          ...packPointerChange,
          caseNumber: caseLawDecisions.caseNumber,
          slug: caseLawDecisions.slug,
        });
  await recordCorpusPackRefsTx(tx, movedPackDecisionIds(updated));
  if (updated.length > 0 && withdrawnCopy.length > 0) {
    await giveUpWithdrawnCorpusCopyTx(tx, {
      decisionId: existing.id,
      addresses: withdrawnCopy,
    });
  }
  const updatedRow = updated.at(0);
  // Compare with the docket locked for this write. Another observation may
  // have moved it since identity resolution. Listing-only writes have no
  // replaced state, and unchanged dockets wait for the operator's refresh.
  if (
    updatedRow !== undefined &&
    replacedState !== null &&
    updatedRow.caseNumber !== replacedState.caseNumber
  ) {
    await refreshCaseLawDecisionSlugTx(tx, updatedRow);
  }

  await releaseEndedWithdrawalHolds(tx, {
    updated: updated.length > 0,
    decisionId: existing.id,
    since: endsWithdrawalAt,
  });

  if (updated.length > 0 && composition !== null) {
    const merged = {
      sourceId,
      decisionId: existing.id,
      supplements: composedSupplements,
    };
    await markSupplementsMerged(tx, merged);
    // The document this update wrote is the one the supplements left out are
    // no longer in.
    await detachSupplementsLeftOut(tx, merged);
  }

  if (updated.length === 0) {
    // A newer observation owns the row. Its durable mirror state decides
    // whether this page may advance: a pending winner still needs the source
    // page as its replay path. A miss still owned by this observation needs
    // a new plan against the row's current state.
    return await lostRowWriteStatus(tx, write, existing.id, {
      payloadFenced:
        staleDatePolicyBasis ||
        storedPayloadUnchanged ||
        endsWithdrawalAt !== null ||
        replacedBlockAnchors !== null ||
        inputProvenance.type !== "observation",
    });
  }

  if (inputProvenance.type === "stored" && inputProvenance.replacement) {
    return null;
  }
  const refreshedAliases = fallbackAliasRows(write, existing.id, existing);
  if (refreshedAliases.length > 0) {
    await tx
      .insert(caseLawDecisionFallbackIdentities)
      .values(refreshedAliases)
      .onConflictDoNothing();
    await confirmFallbackAliasOwnersTx(tx, refreshedAliases);
  }

  if (payloadNeedsGuard) {
    // The row is locked by the update above, so what this reads is what the
    // write below would see. A row that holds a document is not overwritten
    // by one that carries none; a row that already holds this document-less
    // payload is not rewritten with it.
    const payloadState = await readDocumentlessPayloadStateTx(
      tx,
      write,
      existing,
    );
    if (payloadState === undefined || payloadState.holdsDocument) {
      // The description update above commits with this status, and its
      // columns (the country among them) are projection inputs.
      await reconcileStableProjection(tx, write, existing.id, projectionLock);
      return await lostRowWriteStatus(tx, write, existing.id, {
        payloadFenced: false,
      });
    }
    if (payloadState.differs) {
      const written = await tx
        .update(caseLawDecisions)
        .set({ ...payloadColumns, updatedAt: new Date() })
        .where(
          and(
            eq(caseLawDecisions.id, existing.id),
            eq(caseLawDecisions.sourceId, sourceId),
          ),
        )
        .returning(packPointerChange);
      await recordCorpusPackRefsTx(tx, movedPackDecisionIds(written));
    }
  }

  if (!preservesExistingDetail) {
    await refreshHostDecisionIdentifiersTx(tx, {
      decisionId: existing.id,
      identifiers: write.plan.identifierRows,
    });
    await writeDecisionJudges(tx, write, existing.id);
    await writeDecisionMassime(tx, write.plan.massime, existing.id);
  }
  return null;
};

/**
 * Finish an inserted row in the row write's transaction, after the row and
 * its identifiers are written under their resolution write: its judges and
 * its citations.
 */
const finishInsertedRowTx = async (
  tx: CitationGraphTransaction<Transaction>,
  write: DecisionRowWrite,
  insertedId: SafeId<"caseLawDecision">,
  projectionLock: ActiveCorpusProjectionSourceLock | null,
): Promise<DecisionRowWriteStatus> => {
  const {
    observedAt,
    plan: { citations },
  } = write;
  await writeDecisionReviews(tx, {
    decisionId: insertedId,
    country: write.result.country,
    previousIdentity: null,
    reviews: write.plan.reviews,
  });

  await writeDecisionJudges(tx, write, insertedId);
  await writeDecisionMassime(tx, write.plan.massime, insertedId);

  switch (citations.disposition) {
    case "annotation-only":
      break;
    case "legacy-graph":
      if (citations.references.length > 0) {
        // Settled as they are written, in the transaction that writes them.
        // One indexed lookup per citation against the fetch and parse this
        // page already paid for; without it every new citation waits for the
        // standing walk to come round, and the citator trails the crawl.
        await writeDecisionCitations(tx, {
          decisionId: insertedId,
          citations,
          observedAt,
          stored: false,
        });
      }
      break;
    default:
      citations satisfies never;
      panic("Unhandled citation disposition");
  }
  await runDecisionWriteExtension(tx, insertedId, {
    payload: {
      ...write.plan.corpusPayload,
      contentHash: corpusContentHash(write.plan.corpusPayload),
    },
    ...(write.signal === undefined ? {} : { signal: write.signal }),
  });
  await reconcileStableProjection(tx, write, insertedId, projectionLock);
  await recordParsedGenerationTx(tx, { write, phase: "row" });
  return DECISION_ROW_WRITE_STATUS.APPLIED;
};

/** The fallback identity aliases a write reserves for its decision. */
const fallbackAliasRows = (
  write: DecisionRowWrite,
  decisionId: SafeId<"caseLawDecision">,
  previous?: DecisionRowWrite["existing"],
) =>
  decisionFallbackState({
    storage: write.storageIdentity,
    previous,
    persistedSourceDocumentId: write.persistedSourceDocumentId,
  }).aliases.map((identityKey) => ({
    sourceId: write.sourceId,
    identityKey,
    decisionId,
  }));

/** Every reserved alias must name the decision that reserved it. */
const confirmFallbackAliasOwnersTx = async (
  tx: Transaction,
  rows: ReturnType<typeof fallbackAliasRows>,
) => {
  const [first] = rows;
  if (first === undefined) {
    return;
  }
  const owners = await tx
    .select({
      id: canonicalDecisionIdSql(caseLawDecisionFallbackIdentities.decisionId),
    })
    .from(caseLawDecisionFallbackIdentities)
    .where(
      and(
        eq(caseLawDecisionFallbackIdentities.sourceId, first.sourceId),
        inArray(
          caseLawDecisionFallbackIdentities.identityKey,
          rows.map(({ identityKey }) => identityKey),
        ),
      ),
    )
    .limit(rows.length);
  if (
    owners.length !== rows.length ||
    owners.some(({ id }) => id !== first.decisionId)
  ) {
    panic("Fallback alias reservation conflicts with its decision owner");
  }
};

/**
 * Lock the write's fallback identity keys in a fixed order and read the
 * decision that holds them now: the existing row a content or strong identity
 * resolves to, or `IDENTITY_MOVED` when another decision took it since the
 * plan read it.
 */
const lockFallbackWinnerTx = async (
  tx: Transaction,
  write: DecisionRowWrite,
): Promise<
  | { type: "moved" }
  | { type: "settled"; existing: DecisionRowWrite["existing"] }
> => {
  const { sourceId, decisionId, existing } = write;
  // Sorted strong aliases and weak evidence locks prevent inverse-order deadlocks.
  await lockCaseLawFallbackIdentities({
    tx,
    sourceId,
    identityKeys: decisionStorageLockKeys(write.storageIdentity),
  });
  if (
    write.storageIdentity.type !== "content" &&
    write.storageIdentity.type !== "strong"
  ) {
    return { type: "settled", existing };
  }
  const match = await findFallbackDecisionTx(tx, write);
  if (match.type === EXISTING_ROW_CHANGED) {
    return { type: "moved" };
  }
  const winner = match.type === "found" ? match.row : undefined;
  // A re-parse writes its own row, whose identity the new document may move.
  if (write.inputProvenance.type !== "observation" && winner === undefined) {
    return { type: "settled", existing };
  }
  if (
    existing !== undefined
      ? winner?.id !== existing.id
      : winner !== undefined && winner.id !== decisionId
  ) {
    return { type: "moved" };
  }
  return { type: "settled", existing: winner };
};

const lockRowParkIdentitiesTx = async (
  tx: Transaction,
  {
    sourceId,
    result,
    observationOrder,
    heldDecisionCheck,
    unreadDetailIdentities,
    existing,
  }: DecisionRowWrite,
): Promise<UnreadDetailFence | null> => {
  const sourceDocumentId = result.sourceDocumentId;
  const fence =
    sourceDocumentId === undefined || result.isListingOnly === true
      ? null
      : { sourceId, sourceDocumentId, observationOrder };
  const identities =
    heldDecisionCheck?.observation.sourceIdentityCandidates ??
    (existing === undefined && fence !== null
      ? (unreadDetailIdentities ?? [fence.sourceDocumentId])
      : undefined);
  if (identities !== undefined) {
    await lockSourceIdentitiesTx(tx, sourceId, identities);
  }
  return fence;
};

/**
 * The owner's end cleared the mark with this update: every hold at that
 * instant ends with it, in the same transaction.
 */
const releaseEndedWithdrawalHolds = async (
  tx: Pick<Transaction, "delete">,
  {
    updated,
    decisionId,
    since,
  }: {
    updated: boolean;
    decisionId: SafeId<"caseLawDecision">;
    since: TimestampCasToken | null;
  },
) => {
  if (updated && since !== null) {
    await releaseWithdrawalHoldsAtTx(tx, { decisionId, since });
  }
};

const clearOwnedUnreadDetail = async (
  tx: Transaction,
  fence: UnreadDetailFence | null,
) => {
  if (fence !== null && (await supersedableUnreadDetailTx(tx, fence))) {
    await clearUnreadDetailEvidenceTx(tx, fence);
  }
};

/**
 * Write the decision's row, its identifiers and citations in one transaction.
 * Every statement that writes the decision's own rows runs here; the phases
 * around them are read, planned and finished by the helpers it calls.
 */
const writeDecisionRow = async (
  scopedDb: ScopedDb,
  write: DecisionRowWrite,
  slugLadder?: DecisionSlugLadder,
): Promise<DecisionRowWriteStatus> =>
  await admitDecisionRowWrite(scopedDb, write, async (tx, heldDecision) => {
    const {
      sourceId,
      decisionId,
      composition,
      composedSupplements,
      inputProvenance,
    } = write;
    const replacement =
      inputProvenance.type === "stored"
        ? inputProvenance.replacement
        : undefined;
    if (replacement) {
      // The ledger needs UPDATE. Upgrading a projection share after the
      // decision lock can wait on an attachment taking those locks in order.
      await lockCaseLawSourceRows({
        tx,
        sourceIds: [sourceId],
        strength: "update",
      });
    }
    unclaimStagedCorpus(write);
    const unread = await lockRowParkIdentitiesTx(tx, write);
    const fallbackWinner = await lockFallbackWinnerTx(tx, write);
    if (fallbackWinner.type === "moved") {
      return DECISION_ROW_WRITE_STATUS.IDENTITY_MOVED;
    }
    const { existing } = fallbackWinner;
    if (existing === undefined && heldDecision !== null) {
      // The exclusive admission precedes every canonical row insert. Recheck
      // under it so no host insert or other publisher post lands beside it.
      const candidate = await matchHostDecisionsTx(heldDecision.tx, {
        ...heldDecision.check,
        sourceId,
      });
      if (candidate.type !== "none") {
        return DECISION_ROW_WRITE_STATUS.IDENTITY_MOVED;
      }
    }
    // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
    const projectionLock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
      family: "case_law",
      sourceId,
    });
    if (composition !== null) {
      // A supplement stored or merged since the composition was read would
      // otherwise be left out of this write, and nothing would ask again.
      await lockSupplementTarget(tx, composition.key);
      const current = await selectComposableSupplements(tx, {
        key: composition.key,
        decisionId,
        judgment: composition.judgment,
      });
      if (!sameSupplementVersions(current, composedSupplements)) {
        return DECISION_ROW_WRITE_STATUS.SUPPLEMENTS_MOVED;
      }
    }
    // Before any lock on the row itself. A new decision is only inserted: a
    // row stored under its id meanwhile fails the insert, unchanged.
    const countedInputs = existing
      ? await lockRefreshedStatisticsTx(tx, write, existing.id)
      : "kept";
    if (
      !(await lockRetainedFailureEvidenceForDecisionWrite(tx, {
        claim: write.retainedEvidenceClaim,
        existing,
      }))
    ) {
      return DECISION_ROW_WRITE_STATUS.WINNER_SETTLED;
    }
    if (existing) {
      const {
        replacedState,
        payloadNeedsGuard,
        set,
        staleCitationScopePayload,
        staleDatePolicyBasis,
        where,
        endsWithdrawalAt,
        withdrawnCopy,
        keptCopyRefused,
      } = await describeRowUpdateTx(tx, write, existing);
      if (
        !staleDatePolicyBasis &&
        (staleCitationScopePayload || keptCopyRefused)
      ) {
        return DECISION_ROW_WRITE_STATUS.STALE_PAYLOAD;
      }
      const prior =
        replacement === undefined
          ? null
          : await admitReplacementTx(tx, write, {
              replacement,
              set,
              replacedState,
            });
      if (replacement !== undefined && prior === null) {
        return DECISION_ROW_WRITE_STATUS.REREAD_REFUSED;
      }
      // The row and its identifiers change under the resolution write, which
      // reopens what the change answers differently before the citations
      // below are rewritten and settled. A status here ends the write.
      const { value: ended } = await writeDecisionResolution(
        tx,
        [existing.id],
        async (rowTx) => ({
          value: await refreshDecisionRowTx(rowTx, write, {
            existing,
            update: {
              replacedState,
              set,
              where,
              staleDatePolicyBasis,
              endsWithdrawalAt,
              withdrawnCopy,
            },
            payloadNeedsGuard,
            projectionLock,
          }),
          written: writtenDecisions([existing]),
        }),
        { countedInputs },
      );
      if (ended !== null) {
        return ended;
      }

      const status = await finishRefreshedRowTx({
        tx,
        write,
        existing,
        replacedState,
        projectionLock,
      });
      if (status === DECISION_ROW_WRITE_STATUS.APPLIED) {
        if (replacement !== undefined && prior !== null) {
          // A worker can disappear before it even reserves the mirror. Bind the
          // complete first commit independently of the settled audit receipt.
          const [proof] = await tx
            .select(replacementProof)
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, existing.id));
          const priorSnapshot = {
            ...prior,
            ...(proof ?? panic("Missing replacement")),
          };
          await settleReplacementTx(tx, replacement.item, {
            state: "done",
            priorSnapshot,
          });
        }
        if (!replacement) {
          await clearOwnedUnreadDetail(tx, unread);
        }
      }
      return status;
    }

    if (inputProvenance.type !== "observation") {
      // A reparse must never recreate a removed decision under a new identity.
      return DECISION_ROW_WRITE_STATUS.STALE_PAYLOAD;
    }

    if (slugLadder === undefined) {
      panic("Missing slug for a new case-law decision");
    }

    // The new row and its identifiers arrive under the resolution write,
    // which queues them for the citations they can answer.
    const { value: insertedId } = await writeDecisionResolution(
      tx,
      [decisionId],
      async (rowTx) => {
        const id = await insertDecisionRowsTx(
          rowTx,
          write,
          slugLadder,
          projectionLock,
        );
        return { value: id, written: writtenDecisions([{ id }]) };
      },
      { countedInputs },
    );
    await persistOwnCollectionPartTx(heldDecision, write, scopedDb);
    await clearOwnedUnreadDetail(tx, unread);
    return await finishInsertedRowTx(tx, write, insertedId, projectionLock);
  });

/**
 * Write the decision's row, allocating a new decision's slug: the base slug
 * first, then a candidate per attempt while the slug index holds the one
 * before it. Every candidate is tried within the one row write.
 *
 * Pass the original error through: the pipeline's halt semantics inspect
 * its type (a TimeoutError holds the cursor), which a wrapper would hide.
 */
export const writeDecisionRowWithSlug = async (
  scopedDb: ScopedDb,
  write: DecisionRowWrite,
): Promise<Result<DecisionRowWriteStatus, unknown>> => {
  const {
    sourceId,
    existing,
    persistedSourceDocumentId,
    storageIdentity,
    result,
  } = write;
  const slugLadder: DecisionSlugLadder = caseLawDecisionSlugLadder({
    sourceId,
    caseNumber: result.caseNumber,
    identity: persistedSourceDocumentId
      ? { type: "document", sourceDocumentId: persistedSourceDocumentId }
      : {
          type: "fallback",
          columns: decisionFallbackState({ storage: storageIdentity }).columns,
        },
  });
  const baseSlug = slugLadder(0);

  const rowWrite = await Result.tryPromise({
    try: async () =>
      await writeDecisionRow(
        scopedDb,
        write,
        existing ? undefined : slugLadder,
      ),
    catch: (cause: unknown) => cause,
  });
  if (
    Result.isError(rowWrite) &&
    CaseLawSlugsExhaustedError.is(rowWrite.error)
  ) {
    logger.warn("case_law.ingestion.slug_candidates_exhausted", {
      sourceId,
      baseSlug,
      attempts: CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.length,
    });
  }
  return rowWrite;
};

/**
 * Whether a row write lost a race to insert the same publisher identity,
 * fallback identity or fallback content, or chose a slug another decision
 * gave up while it ran. The contract release relies on the fallback unique
 * indexes the expansion validated online. A retry reads the slug as retired
 * and skips it; a ladder left with no free candidate then ends in
 * `CaseLawSlugsExhaustedError`, which is never contention.
 */
export const isConcurrentIdentityInsert = (error: unknown): boolean =>
  // Exhaustion carries the last candidate's refusal as its cause.
  !CaseLawSlugsExhaustedError.is(error) &&
  [
    CASE_LAW_DECISIONS_SOURCE_DOCUMENT_IDX,
    "case_law_decisions_pkey",
    CASE_LAW_DECISION_RETIRED_SLUGS_PKEY,
    ...FALLBACK_DECISION_UNIQUE_INDEXES.map(({ name }) => name),
  ].some((constraint) =>
    isPgConstraintError(error, PG_ERROR.UNIQUE_VIOLATION, constraint),
  );

/**
 * The identifier rows a decision's first write stores, each the host's own
 * claim. A fixture that stands for an ingested row stores them through this.
 */
export const insertedIdentifierRows = (
  decisionId: SafeId<"caseLawDecision">,
  identifierRows: DecisionRowWrite["plan"]["identifierRows"],
) =>
  identifierRows.map((identifier) => ({
    decisionId,
    ...identifier,
    independentClaims: [DECISION_IDENTIFIER_CLAIM.HOST],
  }));
