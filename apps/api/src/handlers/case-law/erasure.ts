import { panic, Result } from "better-result";
import { and, eq, inArray, or, sql } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";
import { ConcurrentModificationError } from "@stll/errors/concurrent-modification-error";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawCitationDoctrineReviews,
  caseLawDecisionAliases,
  caseLawDecisionAliasMovedIdentities,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawIndexJobs,
} from "@/api/db/schema";
import type { CaseLawErasureReason } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  lockSupplementDocketsTx,
  sameStandingSupplements,
  standingSupplementsOf,
} from "@/api/handlers/case-law/ingestion/absorption-row-locks";
import { withholdStandingSupplementsTx } from "@/api/handlers/case-law/ingestion/supplement-withholding";
import { captureError } from "@/api/lib/analytics/capture";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import { parkAttachmentsOfErasedDecisionTx } from "@/api/lib/case-law/held-attachment-erasure";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  lockCaseLawDecisionRowsForRemoval,
  lockCaseLawRemovalSources,
  lockCaseLawRepublication,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import {
  cancelCaseLawCorpusUploadIntents,
  completeCaseLawCorpusUploadIntentCleanups,
  isCorpusObjectInUseTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import type { CancelledCaseLawCorpusUploadIntent } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  enqueueCaseLawRawSweepTx,
  rawSweepSettleAfter,
  sweepCaseLawRawDecision,
} from "@/api/lib/legal-search/case-law-raw-sweeps";
import type { CaseLawRawSweepOutcome } from "@/api/lib/legal-search/case-law-raw-sweeps";
import { removeDecisionFromIndex } from "@/api/lib/legal-search/case-law-search-index";
import { deleteHeldCorpusObject } from "@/api/lib/legal-search/corpus-address-holds";
import {
  CorpusIndexProjectionSubjectMissingError,
  lockActiveCorpusProjectionSourceTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { deleteCorpusDocument } from "@/api/lib/legal-search/corpus-storage";
import {
  caseLawCorpusTombstoneWriter,
  CORPUS_TOMBSTONE_REASON,
  writeCaseLawRedactionTombstonesTx,
} from "@/api/lib/legal-search/corpus-tombstones";
import type { CorpusTombstoneWriter } from "@/api/lib/legal-search/corpus-tombstones";
import {
  classifyCaseLawRawKey,
  deleteRawKeys,
  RAW_KEY_OWNERSHIP,
} from "@/api/lib/legal-search/raw-source-storage";
import { eraseDecisionReconciliationPayloadsTx } from "@/api/lib/legal-search/reconciliation-store";
import {
  REMOVAL_SUPERSEDED_REASON,
  supersededRemovalEvidence,
} from "@/api/lib/legal-search/removal-evidence";
import type {
  RemovalEvidence,
  RemovalSupersededReason,
} from "@/api/lib/legal-search/removal-evidence";
import type {
  ClaimedErasureRecovery,
  RemovalRetryItem,
} from "@/api/lib/legal-search/removal-reconciliation-store";
import { retainClaimedErasureTx } from "@/api/lib/legal-search/removal-reconciliation-store";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

/** Wall-clock bound on the raw listing, reads and deletes of an erasure. */
const RAW_ERASE_TIMEOUT_MS = 60_000;

/**
 * When the sweeper first follows an erasure up. The erasure sweeps inline;
 * this is the retry when that sweep failed or the process died before it.
 */
const RAW_SWEEP_FOLLOW_UP_MS = 5 * 60 * 1000;

/**
 * GDPR redaction / takedown for a case-law decision. Personal data lives
 * in (up to) five places once the migration is underway, and erasure
 * must hit all of them:
 *
 *   1. The corpus index, through the projection queue: clearing the canonical
 *      content moves the decision's desired state to a delete.
 *   2. The pg-fts projection (case_law_search_documents).
 *   3. The object-storage corpus payloads (text/sections/AST).
 *   4. The Postgres canonical columns (fulltext/sections/document_ast).
 *   5. The publisher's raw payloads and files, under the decision's own
 *      raw prefix (see `case-law-raw-sweeps.ts`).
 *   6. Supplements (such as written reasons published apart from their
 *      ruling): those merged into it, and the one it stood for when it is
 *      a supplement's own standalone row. Their rows go, and their raw
 *      payloads, which the decision owns under the same prefix; a copy its
 *      judgment holds is deleted by key. A supplement whose own row still
 *      stands beside the decision is withheld from every public read in the
 *      same commit, with its document kept (`supplement-withholding.ts`).
 *
 * The decision row itself is kept (citation-graph node) but stripped of
 * personal text. `content_hash` is nulled so nothing re-projects the body.
 * The erasure is recorded in case_law_index_jobs.
 */
type EraseCancelledIntentObjectsOptions = {
  cancelledIntents: readonly CancelledCaseLawCorpusUploadIntent[];
  decisionId: SafeId<"caseLawDecision">;
  tombstone: CorpusTombstoneWriter;
  scopedDb: ScopedDb;
  deleteCorpus?: typeof deleteCorpusDocument;
};

type CancelledIntentErasure = {
  /** Intents whose every payload is beyond reach; only these lose their row. */
  cleanedIntentIds: SafeId<"caseLawCorpusUploadIntent">[];
  /** Intents still holding a payload; their rows stay as retry targets. */
  incomplete: {
    intentId: SafeId<"caseLawCorpusUploadIntent">;
    error: unknown;
  }[];
};

/**
 * Erase the payloads of every cancelled upload intent and split the intents
 * by outcome. A failed DELETE keeps the intent on the retry path exactly as
 * it keeps a decision's pointer columns; a tombstoned member is unreadable,
 * so its reservation has nothing left to own.
 */
export const eraseCancelledIntentObjects = async ({
  cancelledIntents,
  decisionId,
  tombstone,
  scopedDb,
  deleteCorpus = deleteCorpusDocument,
}: EraseCancelledIntentObjectsOptions): Promise<CancelledIntentErasure> => {
  const erasures = await Promise.all(
    cancelledIntents.map(async (intent) => ({
      intentId: intent.id,
      // db-await-in-loop: at most one active reservation per decision, three objects; each commits its own hold, so a failure undoes no other's
      erasure: await eraseCorpusObjects({
        keys: {
          textKey: intent.textKey,
          sectionsKey: intent.sectionsKey,
          astKey: intent.astKey,
        },
        decisionId,
        tombstone,
        scopedDb,
        deleteCorpus,
      }),
    })),
  );
  const result: CancelledIntentErasure = {
    cleanedIntentIds: [],
    incomplete: [],
  };
  for (const { intentId, erasure } of erasures) {
    switch (erasure.type) {
      case "deleted":
      case "tombstoned":
        result.cleanedIntentIds.push(intentId);
        break;
      case "incomplete":
        result.incomplete.push({ intentId, error: erasure.error });
        break;
      default:
        erasure satisfies never;
        return panic(`Unhandled erasure: ${String(erasure)}`);
    }
  }
  return result;
};

const ACCEPTED_REDACTION: unique symbol = Symbol("accepted-case-law-redaction");

/** Only the canonical owner issues this after committing the evidence fence. */
export type CaseLawRedactionClaim = {
  readonly recovery: ClaimedErasureRecovery;
  readonly [ACCEPTED_REDACTION]: true;
  readonly decisionId: SafeId<"caseLawDecision">;
  readonly decisionIds: readonly SafeId<"caseLawDecision">[];
  readonly scopedDb: ScopedDb;
};

type RedactInput = {
  /**
   * Why the decision is erased, recorded on each of its `redact` rows. No
   * default: only an import rollback leaves a row that may be removed.
   */
  reason: CaseLawErasureReason;
  retryItem?: RemovalRetryItem | undefined;
  prepareSupplementHolders?: (
    claim: CaseLawRedactionClaim,
  ) => Promise<Result<void, DatabaseError>>;
  evidence?: RemovalEvidence | undefined;
  decisionId: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
  /** Test seam; production holds each object while it deletes it. */
  deleteCorpus?: typeof deleteCorpusDocument;
  /** Test seam; production sweeps through the documents bucket client. */
  sweepRaw?: typeof sweepCaseLawRawDecision;
  /** Test seam; production locks the decision's projection source. */
  lockSource?: typeof lockActiveCorpusProjectionSourceTx;
};

/** How the publisher's own payloads and files were reached. */
type RawErasure =
  | { type: "swept"; legacyRaw: LegacyRawErasure }
  | { type: "incomplete"; error: unknown };

/**
 * Whether objects of the earlier source-wide raw layout remain in the
 * decision's source. The decision may have been served bytes stored there;
 * they are shared by content, so they go only with the source-wide legacy
 * sweep, and the erasure's sweep entry stays until they have.
 */
type LegacyRawErasure = Extract<
  CaseLawRawSweepOutcome,
  { type: "swept" }
>["legacy"];

export type RedactCaseLawDecisionOutcome =
  | { type: "superseded"; reason: RemovalSupersededReason }
  | { type: "not-found" }
  /**
   * Every store was scrubbed. `erasure` says how the corpus payloads were
   * reached: deleted outright, or tombstoned because they are members of a
   * pack that carries other decisions. Both are complete erasures — a
   * tombstoned address is served to nobody — and they are distinguished
   * because only one of them leaves bytes for a later rewrite to reclaim.
   */
  | {
      type: "redacted";
      erasure: "deleted" | "tombstoned";
      legacyRaw: LegacyRawErasure;
    }
  /**
   * The row is redacted and every index copy removed, but at least one
   * corpus object still holds the payload. Its pointer columns are kept as
   * retry targets and a failed audit row records the cause.
   */
  | { type: "corpus-objects-remain"; error: unknown };

/** Whether every corpus payload a decision pointed at is beyond reach. */
type CorpusObjectErasure =
  | { type: "deleted" }
  /**
   * At least one payload was a member of a pack the erasure cannot delete
   * without taking other decisions' payloads with it. Those addresses are
   * tombstoned: no reader serves them again, which is the erasure. The
   * bytes leave the pack when it is next rewritten.
   */
  | { type: "tombstoned"; tombstoned: string[] }
  /**
   * A DELETE failed, so an object still holds the payload. The pointer
   * columns stay as retry targets.
   */
  | { type: "incomplete"; error: unknown };

type EraseCorpusObjectsOptions = {
  keys: Parameters<typeof deleteCorpusDocument>[0];
  decisionId: SafeId<"caseLawDecision">;
  tombstone: CorpusTombstoneWriter;
  scopedDb: ScopedDb;
  deleteCorpus?: typeof deleteCorpusDocument;
};

/** Erase a decision's corpus payloads and say how each one was reached. */
export const eraseCorpusObjects = async ({
  keys,
  decisionId,
  tombstone,
  scopedDb,
  deleteCorpus = deleteCorpusDocument,
}: EraseCorpusObjectsOptions): Promise<CorpusObjectErasure> => {
  const outcome = await Result.tryPromise({
    try: async () =>
      await deleteCorpus(keys, {
        decisionId,
        tombstone,
        deleteObject: deleteHeldCorpusObject({
          isInUse: isCorpusObjectInUseTx,
          scopedDb,
        }),
      }),
    // The cause travels unchanged into the audit row and telemetry.
    catch: (cause) => cause,
  });
  if (Result.isError(outcome)) {
    return { type: "incomplete", error: outcome.error };
  }
  switch (outcome.value.type) {
    case "deleted":
      return { type: "deleted" };
    case "tombstoned":
      return {
        type: "tombstoned",
        tombstoned: outcome.value.tombstoned.map(formatCorpusLocation),
      };
    default: {
      outcome.value satisfies never;
      return panic(`Unhandled value: ${String(outcome.value)}`);
    }
  }
};

type FailedRedactionAuditOptions = {
  decisionId: SafeId<"caseLawDecision">;
  error: unknown;
  reason: CaseLawErasureReason;
  scopedDb: ScopedDb;
};

const recordFailedRedactionAudit = async ({
  decisionId,
  error,
  reason,
  scopedDb,
}: FailedRedactionAuditOptions): Promise<void> => {
  const errorMessage =
    error instanceof Error ? error.message : "Unknown corpus redaction error";
  await scopedDb((tx) =>
    // audit: skip — this insert IS the append-only failed erasure audit row
    tx.insert(caseLawIndexJobs).values({
      decisionId,
      operation: "redact",
      status: "failed",
      erasureReason: reason,
      contentHash: null,
      errorMessage: errorMessage.slice(0, 2048),
    }),
  );
};

/** What the fencing transaction settled. */
type RedactionFence =
  | {
      type: "fenced";
      canonicalId: SafeId<"caseLawDecision">;
      claimDecisionId: SafeId<"caseLawDecision">;
      decisions: FencedDecision[];
      recovery: ClaimedErasureRecovery;
    }
  /** No such row, or none the projection knows: nothing to redact. */
  | { type: "superseded"; reason: RemovalSupersededReason }
  | { type: "missing" }
  /** The fence itself failed, which says nothing about the row. */
  | { type: "lock-failed"; cause: unknown };

type SupersededFenceEvidenceOptions = {
  evidence: RemovalEvidence;
  decisions: readonly Parameters<typeof supersededRemovalEvidence>[1][];
  decisionId: SafeId<"caseLawDecision">;
  canonicalId: SafeId<"caseLawDecision">;
};

/** Why removal evidence no longer authorizes this fence, or null when it does. */
const supersededFenceEvidence = ({
  evidence,
  decisions,
  decisionId,
  canonicalId,
}: SupersededFenceEvidenceOptions): RemovalSupersededReason | null => {
  const requested = decisions.find(({ id }) => id === decisionId);
  if (requested === undefined) {
    return REMOVAL_SUPERSEDED_REASON.IDENTITY_CHANGED;
  }
  const reason = supersededRemovalEvidence(evidence, requested);
  if (reason !== null) {
    return reason;
  }
  // An alias's absence cannot authorize the first redaction of another live canonical row.
  return canonicalId !== decisionId &&
    decisions.some(
      ({ id, redactedAt }) => id === canonicalId && redactedAt === null,
    )
    ? REMOVAL_SUPERSEDED_REASON.CANONICAL_CHANGED
    : null;
};

type RetainRedactionClaimOptions = {
  requested: Pick<
    typeof caseLawDecisions.$inferSelect,
    | "id"
    | "sourceId"
    | "sourceDocumentId"
    | "sourceObservedAt"
    | "sourceObservationOrder"
  >;
  evidence: RemovalEvidence | undefined;
  retryItem: RemovalRetryItem | undefined;
};

/** Retain the requested decision's accepted erasure inside the fence. */
const retainRedactionClaimTx = async (
  tx: Transaction,
  { requested, evidence, retryItem }: RetainRedactionClaimOptions,
): Promise<ClaimedErasureRecovery> => {
  const now = new Date();
  return await retainClaimedErasureTx(tx, {
    retryItem,
    now,
    decisionId: requested.id,
    sourceId: requested.sourceId,
    evidence: evidence ?? {
      type: "existing-redaction",
      decisionId: requested.id,
      sourceId: requested.sourceId,
      sourceDocumentId: requested.sourceDocumentId,
      sourceObservedAt: requested.sourceObservedAt?.toISOString() ?? null,
      sourceObservationOrder:
        requested.sourceObservationOrder?.toString() ?? null,
      observedAt: now.toISOString(),
    },
  });
};

type FencedDecision = {
  cancelledIntents: Awaited<
    ReturnType<typeof cancelCaseLawCorpusUploadIntents>
  >;
  decision: Pick<
    typeof caseLawDecisions.$inferSelect,
    | "id"
    | "sourceId"
    | "textS3Key"
    | "normalizedS3Key"
    | "astS3Key"
    | "sourceRawS3Key"
    | "redactedAt"
  >;
  /** Supplement payloads stored under another decision's prefix. */
  supplementRawKeys: string[];
};

/** Withdraw a retired publisher's copy while retaining the canonical publisher's row. */
const withdrawRetiredIsirAliasTx = async (
  tx: Transaction,
  retiredId: SafeId<"caseLawDecision">,
  canonicalId: SafeId<"caseLawDecision">,
  retired: Pick<
    typeof caseLawDecisions.$inferSelect,
    "sourceId" | "sourceDocumentId"
  >,
): Promise<void> => {
  const { sourceId, sourceDocumentId } = retired;
  const withdrawn = await tx
    .delete(caseLawDecisionSourceIdentities)
    .where(
      and(
        eq(caseLawDecisionSourceIdentities.sourceId, sourceId),
        eq(caseLawDecisionSourceIdentities.decisionId, canonicalId),
        inArray(
          caseLawDecisionSourceIdentities.sourceDocumentId,
          sql`(
          SELECT ${caseLawDecisionAliasMovedIdentities.sourceDocumentId}
          FROM ${caseLawDecisionAliasMovedIdentities}
          WHERE ${caseLawDecisionAliasMovedIdentities.retiredDecisionId} = ${retiredId}
            AND ${caseLawDecisionAliasMovedIdentities.sourceId} = ${sourceId}
          UNION ALL SELECT ${sourceDocumentId}::text
        )`,
        ),
      ),
    )
    .returning({
      sourceId: caseLawDecisionSourceIdentities.sourceId,
      sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
      raw: caseLawDecisionSourceIdentities.sourceRawS3Key,
    });
  await writeCaseLawRedactionTombstonesTx(tx, {
    decisionId: retiredId,
    addresses: withdrawn.map(({ raw }) => raw),
  });
  await eraseDecisionReconciliationPayloadsTx(tx, withdrawn);
  const removedAliases = executedRows(
    await tx.execute(sql`
    SELECT * FROM public.withdraw_isir_retired_alias(${retiredId}::uuid, ${canonicalId}::uuid)
  `),
  );
  if (removedAliases.length !== 1) {
    await Promise.reject(
      new ConcurrentModificationError({
        message:
          "ISIR alias withdrawal was not authorized by the stored proceeding fence",
      }),
    );
    return;
  }
  await recordSystemAudit(tx, "system:case-law-isir-strike-off", {
    subject: createSafeId<"systemScriptRun">(),
    counts: {
      fencedProceedings: 0,
      removedEvidence: 0,
      withdrawnAliases: removedAliases.length,
      withdrawnIdentities: withdrawn.length,
    },
  });
};

const resolveRedactionGroupTx = async (
  tx: Transaction,
  decisionId: SafeId<"caseLawDecision">,
  evidence: RemovalEvidence | undefined,
) => {
  const proceedingStrikeOff =
    evidence?.type === "publisher-absence" &&
    evidence.absence === "isir-proceeding-strike-off";
  await lockCaseLawRepublication({
    tx,
    mode: proceedingStrikeOff ? "exclusive" : "shared",
  });
  const aliasForRequestedId = (
    await tx
      .select({ id: caseLawDecisionAliases.canonicalDecisionId })
      .from(caseLawDecisionAliases)
      .where(eq(caseLawDecisionAliases.retiredDecisionId, decisionId))
      .limit(1)
  ).at(0);
  const detachIsirAlias =
    proceedingStrikeOff && aliasForRequestedId !== undefined;
  const canonicalId = detachIsirAlias
    ? decisionId
    : (aliasForRequestedId?.id ?? decisionId);
  const aliases = await tx
    .select({ id: caseLawDecisionAliases.retiredDecisionId })
    .from(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.canonicalDecisionId, canonicalId));
  const decisionIds = [canonicalId, ...aliases.map(({ id }) => id)].toSorted();
  return {
    canonicalId,
    decisionIds,
    detachedCanonicalId: detachIsirAlias ? aliasForRequestedId.id : null,
  };
};

type FencedPayloadPointers = Pick<
  typeof caseLawDecisions.$inferSelect,
  | "id"
  | "sourceId"
  | "sourceDocumentId"
  | "textS3Key"
  | "normalizedS3Key"
  | "astS3Key"
  | "sourceRawS3Key"
  | "parsedSourceRawS3Key"
>;

const fenceErasedPayloadsTx = async (
  tx: Transaction,
  decision: FencedPayloadPointers,
): Promise<string[]> => {
  // A supplement observed after this point finds its judgment or its own
  // row redacted and is not kept.
  // audit: skip — GDPR redaction; recorded in case_law_index_jobs below
  const erased = await tx
    .delete(caseLawDecisionSupplements)
    .where(
      or(
        eq(caseLawDecisionSupplements.decisionId, decision.id),
        decision.sourceDocumentId === null
          ? undefined
          : and(
              eq(caseLawDecisionSupplements.sourceId, decision.sourceId),
              eq(
                caseLawDecisionSupplements.sourceDocumentId,
                decision.sourceDocumentId,
              ),
            ),
      ),
    )
    .returning({ key: caseLawDecisionSupplements.sourceRawS3Key });
  const identities = await tx
    .select({ raw: caseLawDecisionSourceIdentities.sourceRawS3Key })
    .from(caseLawDecisionSourceIdentities)
    .where(eq(caseLawDecisionSourceIdentities.decisionId, decision.id));
  // Packed addresses must be denied at the same commit that redacts the row.
  await writeCaseLawRedactionTombstonesTx(tx, {
    decisionId: decision.id,
    addresses: [
      decision.textS3Key,
      decision.normalizedS3Key,
      decision.astS3Key,
      decision.sourceRawS3Key,
      decision.parsedSourceRawS3Key,
      ...identities.map(({ raw }) => raw),
      ...erased.map(({ key }) => key),
    ],
  });
  // The decision's own prefix is swept separately.
  return erased.flatMap(({ key }) =>
    key !== null &&
    classifyCaseLawRawKey(key, {
      sourceId: decision.sourceId,
      documentId: decision.id,
    }) === RAW_KEY_OWNERSHIP.FOREIGN &&
    key.startsWith(`case-law/raw/${decision.sourceId}/documents/`)
      ? [key]
      : [],
  );
};

/**
 * Take the projection fence of each decision, in id order, and answer those
 * the projection knows. A fence that fails for any other reason is the error.
 */
const takeProjectionFencesTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  lockSource: typeof lockActiveCorpusProjectionSourceTx,
) => {
  const pendingSourceLocks = [];
  for (const id of decisionIds.toSorted(compareCodeUnit)) {
    const subject = { family: "case_law", entityId: id } as const;
    pendingSourceLocks.push(
      Result.tryPromise({
        // db-await-in-loop: take per-subject projection fences in sorted order before any row changes
        try: async () => await lockSource(tx, subject),
        catch: (cause) => cause,
      }).then((sourceLock) => ({ sourceLock, subject })),
    );
  }
  const lockedSubjects = [];
  for (const { sourceLock, subject } of await Promise.all(pendingSourceLocks)) {
    if (Result.isOk(sourceLock)) {
      lockedSubjects.push({ sourceLock: sourceLock.value, subject });
      continue;
    }
    if (
      !(sourceLock.error instanceof CorpusIndexProjectionSubjectMissingError)
    ) {
      return Result.err(sourceLock.error);
    }
  }
  return Result.ok(lockedSubjects);
};

/** A supplement beside the group moved while the fence took its locks. */
const supplementsMovedFence = (
  decisionId: SafeId<"caseLawDecision">,
): RedactionFence => ({
  type: "lock-failed",
  cause: new ConcurrentModificationError({
    message: `A supplement beside case-law decision ${decisionId} moved during its redaction fence`,
  }),
});

/**
 * Fence the redaction group. Under the graph first, the order every writer
 * takes: graph, republication, sources, decision rows. A removed decision
 * answers no citation and leaves its language group, so the redaction is a
 * resolution write.
 */
const fenceRedactionTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  {
    decisionId,
    lockSource,
    evidence,
    retainRecovery,
    retryItem,
  }: {
    decisionId: SafeId<"caseLawDecision">;
    lockSource: typeof lockActiveCorpusProjectionSourceTx;
    evidence: RemovalEvidence | undefined;
    retainRecovery: boolean;
    retryItem: RemovalRetryItem | undefined;
  },
): Promise<RedactionFence> => {
  const { canonicalId, decisionIds, detachedCanonicalId } =
    await resolveRedactionGroupTx(tx, decisionId, evidence);
  // A supplement whose own row stands beside a decision taken down is
  // withheld with it, read only under the dockets every placement locks;
  // taken before any source or decision row (`lockSupplementDocketsTx`).
  if (!(await lockSupplementDocketsTx(tx, decisionIds))) {
    return supplementsMovedFence(decisionId);
  }
  // A redaction that retains its recovery writes the removal ledger under
  // its sources held exclusively: taken first, before the projection fences
  // share them, so no lock is upgraded while decision rows are held.
  const removalSourceIds = retainRecovery
    ? (
        await tx
          .selectDistinct({ sourceId: caseLawDecisions.sourceId })
          .from(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, decisionIds))
      ).map(({ sourceId }) => sourceId)
    : [];
  await lockCaseLawRemovalSources({ tx, sourceIds: removalSourceIds });
  // Each such row is fenced and locked among them.
  const standing = await standingSupplementsOf(tx, decisionIds);
  // Projection fences before decision rows, the order projection writers
  // take them; and every lock before any row changes, because a failure
  // returned from this callback commits and must find nothing mutated.
  const fences = await takeProjectionFencesTx(
    tx,
    [...decisionIds, ...standing.map(({ rowId }) => rowId)],
    lockSource,
  );
  if (Result.isError(fences)) {
    return { type: "lock-failed", cause: fences.error };
  }
  const lockedSubjects = fences.value;
  await lockCaseLawDecisionRowsForRemoval({
    tx,
    decisionIds: lockedSubjects.map(({ subject }) => subject.entityId),
  });
  // Under the rows' locks, each supplement is still its judgment's, and
  // none joined: a row is withheld only for the judgment that holds it now.
  if (
    !sameStandingSupplements(
      standing,
      await standingSupplementsOf(tx, decisionIds),
    )
  ) {
    return supplementsMovedFence(decisionId);
  }
  const lockedIds = lockedSubjects
    .map(({ subject }) => subject.entityId)
    .filter((id) => decisionIds.includes(id));
  const decisions = await tx
    .select({
      id: caseLawDecisions.id,
      sourceId: caseLawDecisions.sourceId,
      textS3Key: caseLawDecisions.textS3Key,
      normalizedS3Key: caseLawDecisions.normalizedS3Key,
      astS3Key: caseLawDecisions.astS3Key,
      sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
      parsedSourceRawS3Key: caseLawDecisions.parsedSourceRawS3Key,
      redactedAt: caseLawDecisions.redactedAt,
      sourceDocumentId: caseLawDecisions.sourceDocumentId,
      sourceObservedAt: caseLawDecisions.sourceObservedAt,
      sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
    })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, lockedIds));
  if (decisions.length === 0) {
    return { type: "missing" };
  }

  if (evidence !== undefined) {
    const reason = supersededFenceEvidence({
      evidence,
      decisions,
      decisionId,
      canonicalId,
    });
    if (reason !== null) {
      return { type: "superseded", reason };
    }
  }

  const claimDecisionId = decisions.some(({ id }) => id === decisionId)
    ? decisionId
    : canonicalId;
  const requested =
    decisions.find(({ id }) => id === claimDecisionId) ??
    panic("Claim omitted its canonical decision");
  if (retainRecovery && !removalSourceIds.includes(requested.sourceId)) {
    // Its source changed after the removal lock was taken; nothing is
    // mutated yet, and the caller's retry fences the new source.
    return {
      type: "lock-failed",
      cause: new ConcurrentModificationError({
        message: `Case-law decision ${requested.id} changed source during its redaction fence`,
      }),
    };
  }
  const recovery: ClaimedErasureRecovery = !retainRecovery
    ? { type: "external" }
    : await retainRedactionClaimTx(tx, { requested, evidence, retryItem });

  const redactedIds = decisions.map(({ id }) => id);
  await writeDecisionResolution(tx, redactedIds, async (rowTx) => {
    const redaction = replayWrite(caseLawDecisions, {
      // A decision redacted before keeps its time.
      redactedAt: sql`COALESCE(${caseLawDecisions.redactedAt}, ${sql.param(new Date(), caseLawDecisions.redactedAt)})`,
      corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      fulltext: null,
      sections: null,
      documentAst: null,
      contentHash: null,
      // The inline raw column predates object storage; nothing writes it
      // any more, and a row that still holds it holds the publisher's text.
      sourceRaw: null,
    });
    // audit: skip — GDPR redaction; recorded in case_law_index_jobs below
    await rowTx
      .update(caseLawDecisions)
      .set(redaction.set)
      .where(
        and(redaction.setWhere, inArray(caseLawDecisions.id, redactedIds)),
      );
    // A doctrine review quotes the citing decision's own text as evidence, so
    // it goes with that text. Re-reviewing a redacted decision has no text to
    // quote from, so nothing re-creates it.
    await rowTx
      .delete(caseLawCitationDoctrineReviews)
      .where(
        inArray(caseLawCitationDoctrineReviews.citingDecisionId, redactedIds),
      );
    return { value: undefined, written: writtenDecisions(decisions) };
  });

  const pendingFenceResults = [];
  for (const decision of decisions) {
    const { sourceLock, subject } =
      lockedSubjects.find(
        (locked) => locked.subject.entityId === decision.id,
      ) ??
      panic(`Redaction fence read ${decision.id} without its projection lock`);
    pendingFenceResults.push(
      (async () => {
        if (detachedCanonicalId !== null && decision.id === decisionId) {
          await withdrawRetiredIsirAliasTx(
            tx,
            decisionId,
            detachedCanonicalId,
            decision,
          );
        }

        const supplementRawKeys = await fenceErasedPayloadsTx(tx, decision);
        // Another publisher's copy of this decision goes with the same
        // takedown. Covered by this fence's redaction exemption, recorded
        // in case_law_index_jobs below.
        await parkAttachmentsOfErasedDecisionTx(tx, decision.id);
        // The raw prefix is swept below and again once every write that could
        // have started before this fence is over.
        await enqueueCaseLawRawSweepTx(tx, {
          decisionId: decision.id,
          sourceId: decision.sourceId,
          firstAttemptAt: new Date(
            Temporal.Now.instant().epochMilliseconds + RAW_SWEEP_FOLLOW_UP_MS,
          ),
          settleAfter: rawSweepSettleAfter(),
        });
        const cancelledIntents = await cancelCaseLawCorpusUploadIntents({
          decisionIds: [decision.id],
          tx,
        });
        await writeCaseLawRedactionTombstonesTx(tx, {
          decisionId: decision.id,
          addresses: cancelledIntents.flatMap(
            ({ textKey, sectionsKey, astKey }) => [
              textKey,
              sectionsKey,
              astKey,
            ],
          ),
        });
        if (sourceLock !== null) {
          await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
            lock: sourceLock,
            subject,
          });
        }
        await runDecisionWriteExtension(tx, decision.id);
        return { cancelledIntents, decision, supplementRawKeys };
      })(),
    );
  }
  const fencedDecisions = await Promise.all(pendingFenceResults);
  await withholdStandingSupplementsTx(
    tx,
    standing,
    new Map(
      lockedSubjects.map(({ subject, sourceLock }) => [
        subject.entityId,
        sourceLock,
      ]),
    ),
  );
  return {
    type: "fenced",
    canonicalId,
    claimDecisionId,
    recovery,
    decisions: fencedDecisions,
  };
};

export const redactCaseLawDecision = async ({
  decisionId,
  reason,
  scopedDb,
  deleteCorpus = deleteCorpusDocument,
  sweepRaw = sweepCaseLawRawDecision,
  lockSource = lockActiveCorpusProjectionSourceTx,
  evidence,
  prepareSupplementHolders,
  retryItem,
}: RedactInput): Promise<
  Result<RedactCaseLawDecisionOutcome, DatabaseError>
> => {
  const fenced = await runExclusiveCitationGraphTransaction(
    scopedDb,
    async (tx) =>
      await fenceRedactionTx(tx, {
        decisionId,
        lockSource,
        evidence,
        retainRecovery: prepareSupplementHolders !== undefined,
        retryItem,
      }),
  );

  switch (fenced.type) {
    case "fenced":
      break;
    case "superseded":
      return Result.ok({ type: "superseded", reason: fenced.reason });
    case "missing":
      return Result.ok({ type: "not-found" });
    case "lock-failed":
      return Result.err(
        new DatabaseError({
          message: `Case-law redaction could not fence ${decisionId}`,
          cause: fenced.cause,
        }),
      );
    default:
      fenced satisfies never;
      return panic(`Unhandled fence: ${String(fenced)}`);
  }
  return await finishFencedErasure({
    fenced,
    reason,
    scopedDb,
    deleteCorpus,
    sweepRaw,
    prepareSupplementHolders,
  });
};

const finishFencedErasure = async ({
  fenced,
  reason,
  scopedDb,
  deleteCorpus,
  sweepRaw,
  prepareSupplementHolders,
}: {
  fenced: Extract<RedactionFence, { type: "fenced" }>;
  reason: CaseLawErasureReason;
  scopedDb: ScopedDb;
  deleteCorpus: typeof deleteCorpusDocument;
  sweepRaw: typeof sweepCaseLawRawDecision;
  prepareSupplementHolders: RedactInput["prepareSupplementHolders"];
}): Promise<Result<RedactCaseLawDecisionOutcome, DatabaseError>> => {
  const primary = fenced.decisions.find(
    ({ decision }) => decision.id === fenced.canonicalId,
  );
  if (primary === undefined) {
    return panic(
      `Redaction fence omitted canonical decision ${fenced.canonicalId}`,
    );
  }
  const aliasDecisions = fenced.decisions.filter(
    ({ decision }) => decision.id !== fenced.canonicalId,
  );
  const pendingAliasOutcomes = [];
  for (const alias of aliasDecisions) {
    pendingAliasOutcomes.push(
      eraseFencedDecision({
        fenced: alias,
        reason,
        scopedDb,
        deleteCorpus,
        sweepRaw,
      }),
    );
  }
  const aliasOutcomes = await Promise.all(pendingAliasOutcomes);
  const incompleteAlias = aliasOutcomes.find(
    (outcome) => outcome.type === "corpus-objects-remain",
  );
  const primaryOutcome = await eraseFencedDecision({
    fenced: primary,
    reason,
    scopedDb,
    deleteCorpus,
    sweepRaw,
  });
  if (prepareSupplementHolders !== undefined) {
    const prepared = await prepareSupplementHolders({
      [ACCEPTED_REDACTION]: true,
      recovery: fenced.recovery,
      decisionIds: fenced.decisions.map(({ decision }) => decision.id),
      decisionId: fenced.claimDecisionId,
      scopedDb,
    });
    if (prepared.isErr()) {
      return prepared;
    }
  }
  const completedAudits = [...aliasOutcomes, primaryOutcome].flatMap(
    (outcome) => (outcome.type === "redacted" ? [outcome.audit] : []),
  );
  if (completedAudits.length > 0) {
    await scopedDb((tx) =>
      // audit: skip - the success record follows own cleanup and holder withdrawal.
      tx.insert(caseLawIndexJobs).values(
        completedAudits.map((audit): typeof caseLawIndexJobs.$inferInsert => ({
          ...audit,
          operation: "redact",
          status: "succeeded",
          erasureReason: reason,
          contentHash: null,
        })),
      ),
    );
  }
  const outcome = incompleteAlias ?? primaryOutcome;
  const aliasRawPending = aliasOutcomes.some(
    (alias) => alias.type === "redacted" && alias.legacyRaw === "pending",
  );
  return Result.ok(
    outcome.type === "redacted"
      ? {
          type: outcome.type,
          erasure: outcome.erasure,
          legacyRaw: aliasRawPending ? "pending" : outcome.legacyRaw,
        }
      : outcome,
  );
};

type FencedDecisionErasureOutcome =
  | Extract<RedactCaseLawDecisionOutcome, { type: "corpus-objects-remain" }>
  | (Extract<RedactCaseLawDecisionOutcome, { type: "redacted" }> & {
      audit: { decisionId: SafeId<"caseLawDecision">; detail: string | null };
    });

type EraseFencedDecisionOptions = {
  fenced: FencedDecision;
  reason: CaseLawErasureReason;
  scopedDb: ScopedDb;
  deleteCorpus: typeof deleteCorpusDocument;
  sweepRaw: typeof sweepCaseLawRawDecision;
};

const eraseFencedDecision = async ({
  fenced: { cancelledIntents, decision, supplementRawKeys },
  reason,
  scopedDb,
  deleteCorpus,
  sweepRaw,
}: EraseFencedDecisionOptions): Promise<FencedDecisionErasureOutcome> => {
  const decisionId = decision.id;

  // 1. pg-fts projection.
  await removeDecisionFromIndex(decisionId, scopedDb);

  // 2. Object-storage corpus payloads. Delete if ANY key is present: a
  // partially ingested decision (e.g. text written but AST not yet) must
  // still have its personal data erased, not skipped. An incomplete erasure
  // (a failed DELETE, or an object left in place because it holds other
  // members) is recorded as a failed audit row so the outcome is visible.
  const tombstone = caseLawCorpusTombstoneWriter({
    scopedDb,
    reason: CORPUS_TOMBSTONE_REASON.REDACTION,
  });

  let corpusErasure: CorpusObjectErasure = { type: "deleted" };
  if (
    decision.textS3Key !== null ||
    decision.normalizedS3Key !== null ||
    decision.astS3Key !== null
  ) {
    corpusErasure = await eraseCorpusObjects({
      keys: {
        textKey: decision.textS3Key,
        sectionsKey: decision.normalizedS3Key,
        astKey: decision.astS3Key,
      },
      decisionId,
      tombstone,
      scopedDb,
      deleteCorpus,
    });
    if (corpusErasure.type === "incomplete") {
      captureError(
        corpusErasure.error,
        handlerErrorContext(
          "caselaw.redactCaseLawDecision.corpusErasure_error",
          {
            decisionId,
            step: "redactCaseLawDecision.deleteCorpusDocument",
          },
        ),
      );
      await recordFailedRedactionAudit({
        decisionId,
        error: corpusErasure.error,
        reason,
        scopedDb,
      });
    }
  }

  // Reserved uploads cancelled under the decision lock go the same way as
  // the decision's own payloads: only an intent whose objects are all gone
  // loses its row, the rest stay retry targets. The batched row delete is
  // failure-isolated the way the per-intent deletes it replaced were: a
  // redaction that has already scrubbed the objects must go on to scrub the
  // pointers and the index, and a retained cleanup row is a retry target,
  // not a reason to stop.
  const { cleanedIntentIds, incomplete } = await eraseCancelledIntentObjects({
    cancelledIntents,
    decisionId,
    tombstone,
    scopedDb,
    deleteCorpus,
  });
  for (const { error } of incomplete) {
    captureError(
      error,
      handlerErrorContext("caselaw.redactCaseLawDecision", {
        decisionId,
        step: "redactCaseLawDecision.deleteReservedCorpusUpload",
      }),
    );
  }
  const intentCleanup = await Result.tryPromise({
    try: async () =>
      await completeCaseLawCorpusUploadIntentCleanups({
        intentIds: cleanedIntentIds,
        scopedDb,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(intentCleanup)) {
    captureError(
      intentCleanup.error,
      handlerErrorContext("caselaw.redactCaseLawDecision.intentCleanup_error", {
        decisionId,
        step: "redactCaseLawDecision.completeReservedCorpusUploadCleanup",
      }),
    );
  }

  // The publisher's own payloads and files carry the same text as the
  // payloads above, so an erasure that leaves them behind has erased nothing.
  // They live under the decision's own prefix, which no other decision
  // writes to; the sweep deletes that prefix and nothing another decision
  // holds.
  const rawSwept = await Result.tryPromise({
    try: async () =>
      await sweepRaw({
        decisionId,
        sourceId: decision.sourceId,
        scopedDb,
        signal: AbortSignal.timeout(RAW_ERASE_TIMEOUT_MS),
      }),
    catch: (cause) => cause,
  });
  const supplementRawErased = await Result.tryPromise({
    try: async () =>
      await deleteRawKeys(
        supplementRawKeys,
        AbortSignal.timeout(RAW_ERASE_TIMEOUT_MS),
      ),
    catch: (cause) => cause,
  });
  const rawErasure = ((): RawErasure => {
    if (Result.isError(rawSwept)) {
      return { type: "incomplete", error: rawSwept.error };
    }
    if (Result.isError(supplementRawErased)) {
      return { type: "incomplete", error: supplementRawErased.error };
    }
    if (rawSwept.value.type === "incomplete") {
      return { type: "incomplete", error: rawSwept.value.error };
    }
    if (rawSwept.value.type !== "swept") {
      // The fence above erased the row in this very call.
      return panic(`Erased decision swept as ${rawSwept.value.type}`);
    }
    return { type: "swept", legacyRaw: rawSwept.value.legacy };
  })();
  if (rawErasure.type === "incomplete") {
    captureError(
      rawErasure.error,
      handlerErrorContext("caselaw.redactCaseLawDecision.rawErasure_error", {
        decisionId,
        step: "redactCaseLawDecision.sweepSourceRaw",
      }),
    );
    await recordFailedRedactionAudit({
      decisionId,
      error: rawErasure.error,
      reason,
      scopedDb,
    });
  }

  // Clear pointers only once every payload is beyond reach; an incomplete
  // erasure retains exact retry targets while the row tombstone already
  // blocks every reader.
  if (corpusErasure.type !== "incomplete" && rawErasure.type !== "incomplete") {
    await scopedDb(async (tx) => {
      const objectKeys = replayWrite(caseLawDecisions, {
        textS3Key: null,
        normalizedS3Key: null,
        astS3Key: null,
        sourceRawS3Key: null,
        sourceRawContentType: null,
        sourceRawPartPresence: null,
      });
      // audit: skip — GDPR redaction; recorded in case_law_index_jobs below
      await tx
        .update(caseLawDecisions)
        .set(objectKeys.set)
        .where(and(objectKeys.setWhere, eq(caseLawDecisions.id, decisionId)));
      const identityKeys = replayWrite(caseLawDecisionSourceIdentities, {
        sourceRawS3Key: null,
        sourceRawContentType: null,
      });
      await tx
        .update(caseLawDecisionSourceIdentities)
        .set(identityKeys.set)
        .where(
          and(
            identityKeys.setWhere,
            eq(caseLawDecisionSourceIdentities.decisionId, decisionId),
          ),
        );
      await runDecisionWriteExtension(tx, decisionId);
    });
  }

  if (corpusErasure.type === "incomplete") {
    // The failed audit row recorded above is the record of this erasure.
    return {
      type: "corpus-objects-remain",
      error: corpusErasure.error,
    };
  }
  if (rawErasure.type === "incomplete") {
    return {
      type: "corpus-objects-remain",
      error: rawErasure.error,
    };
  }

  const detail =
    [
      corpusErasure.type === "tombstoned"
        ? `tombstoned: ${corpusErasure.tombstoned.join(", ")}`
        : null,
      // Recorded so the audit trail does not read as finished while the
      // source's older raw objects are still stored; see `LegacyRawErasure`.
      rawErasure.legacyRaw === "pending" ? "legacy raw pending" : null,
    ]
      .filter((part) => part !== null)
      .join("; ")
      .slice(0, 2048) || null;
  return {
    type: "redacted",
    audit: { decisionId, detail },
    erasure: corpusErasure.type,
    legacyRaw: rawErasure.legacyRaw,
  };
};
