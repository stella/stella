import { panic, Result } from "better-result";
/**
 * Erasure of a decision whose text a judgment also holds as a supplement.
 *
 * Written reasons merged into their ruling live twice: as the reasons' own
 * row (absorbed, but still the row an erasure names) and inside the ruling's
 * composed document, citations and index entry. Redacting the row removes
 * the supplement record (`erasure.ts`), so every later write of the ruling
 * composes without it; this module makes that write happen now.
 *
 * Each holder is first withheld: it is marked withdrawn, and in the same
 * transaction the erasure records its hold on it (`withdrawal-hold-store.ts`);
 * its document is then taken back through the corpus stores and the
 * citations extracted from it are dropped. A holder already withdrawn keeps
 * its instant and the erasure joins it. Each held judgment is then rebuilt
 * from its own stored payload under the source's ingestion lease; the
 * rebuild composes the supplements that remain, so it is right for every
 * erasure holding that instant, and its write ends the withdrawal and every
 * hold at that instant together.
 *
 * The erasure's retry works from its holds, never from discovery alone: its
 * retry item stays until every hold is gone (its judgment rebuilt, by this
 * erasure or another holding the same instant) or typed as one that cannot
 * be rebuilt from what is stored. Those stay withdrawn and are counted in the
 * source's health; the repair lane does not select a withdrawn row.
 *
 * Which judgments hold the erased row is read from their own record of what
 * they composed, so a run that stopped part way finds them again. It is read
 * again under the docket's supplement lock once the row is tombstoned, which
 * finds a judgment that composed the row while the redaction ran.
 */
import { and, eq, isNotNull } from "drizzle-orm";

import type {
  SourceAdapter,
  StoredRawResultReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { mapWithConcurrency } from "@stll/concurrency";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import type { CaseLawErasureReason } from "@/api/db/schema";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import type {
  CaseLawRedactionClaim,
  RedactCaseLawDecisionOutcome,
} from "@/api/handlers/case-law/erasure";
import { getAdapter } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { processStoredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { rebuildStoredJudgment } from "@/api/handlers/case-law/ingestion/pipeline/stored-judgment";
import { runWithReplayLease } from "@/api/handlers/case-law/ingestion/replay";
import {
  discoverDecisionSupplementHolders,
  type SupplementHolder,
} from "@/api/handlers/case-law/ingestion/supplement-holder-discovery";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import type { SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import { timestampMatchesCasToken } from "@/api/lib/db/timestamp-cas";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import type { RemovalEvidence } from "@/api/lib/legal-search/removal-evidence";
import { clearOwnedErasureRecoveryTx } from "@/api/lib/legal-search/removal-reconciliation-store";
import type {
  OwnedErasureRecovery,
  RemovalRetryItem,
} from "@/api/lib/legal-search/removal-reconciliation-store";
import {
  CANNOT_REBUILD_REASON,
  WITHDRAWAL_HOLD_OWNER,
  WITHDRAWAL_HOLD_STATE,
} from "@/api/lib/legal-search/withdrawal-hold-state";
import type { CannotRebuildReason } from "@/api/lib/legal-search/withdrawal-hold-state";
import {
  markWithdrawalHoldCannotRebuildTx,
  ownerHasOpenHolds,
  readOwnerWithdrawalHolds,
  recordWithdrawalHoldTx,
  releaseEndedWithdrawalHoldTx,
} from "@/api/lib/legal-search/withdrawal-hold-store";
import type {
  WithdrawalHold,
  WithdrawalHoldOwnerRef,
} from "@/api/lib/legal-search/withdrawal-hold-store";
import { logger } from "@/api/lib/observability/logger";

/** Module-private, so only this module constructs an `ErasureWithdrawalEnd`. */
const ERASURE_WITHDRAWAL: unique symbol = Symbol("erasureWithdrawalEnd");

/**
 * Lets the rebuild of a judgment this erasure holds end that withdrawal and
 * no other: the instant its hold names, on that judgment
 * (`OwnWithdrawalEnd` in pipeline/types.ts). Built only here, from the hold
 * the erasure read back.
 */
export type ErasureWithdrawalEnd = {
  readonly [ERASURE_WITHDRAWAL]: true;
  readonly decisionId: SafeId<"caseLawDecision">;
  readonly since: TimestampCasToken;
  readonly owner: WithdrawalHoldOwnerRef;
};

const erasureOwner = (
  claim: Pick<CaseLawRedactionClaim, "decisionId">,
): WithdrawalHoldOwnerRef => ({
  ownerKind: WITHDRAWAL_HOLD_OWNER.ERASURE,
  ownerDecisionId: claim.decisionId,
});

const erasureEnd = (hold: WithdrawalHold): ErasureWithdrawalEnd => ({
  [ERASURE_WITHDRAWAL]: true,
  decisionId: hold.decisionId,
  since: hold.since,
  owner: { ownerKind: hold.ownerKind, ownerDecisionId: hold.ownerDecisionId },
});

/** How long a run waits for a crawl to release the source's lease. */
const HOLDER_LEASE_WAIT_MS = 2 * 60 * 1000;

/** What became of one judgment that held the erased text. */
type ErasedSupplementHolderOutcome =
  /** Rebuilt without the erased supplement; its withdrawal is over. */
  | { type: "recomposed"; judgmentId: SafeId<"caseLawDecision"> }
  /**
   * Still withdrawn under this erasure's hold, which its retry works again:
   * the payload could not be read now, or the lease was busy.
   */
  | { type: "withheld"; judgmentId: SafeId<"caseLawDecision">; reason: string }
  /**
   * Withdrawn, and not rebuildable from what is stored, for the typed reason;
   * counted in the source's health and not retried.
   */
  | {
      type: "cannot-rebuild";
      judgmentId: SafeId<"caseLawDecision">;
      reason: CannotRebuildReason;
    };

export type RedactWithSupplementHoldersOutcome = {
  redaction: RedactCaseLawDecisionOutcome;
  holders: ErasedSupplementHolderOutcome[];
  /**
   * Read from the erasure's durable holds after this run: none is pending.
   * Every judgment it held is rebuilt with its withdrawal ended, or typed as
   * one that cannot be rebuilt. Only then is the erasure's retry complete.
   */
  holdsSettled: boolean;
  ownedRecovery?: OwnedErasureRecovery;
};

type RedactWithSupplementHoldersOptions = {
  /** Why the decision is erased; see `redactCaseLawDecision`. */
  reason: CaseLawErasureReason;
  deferRecoverySettlement?: boolean;
  retryItem?: RemovalRetryItem | undefined;
  evidence?: RemovalEvidence | undefined;
  decisionId: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
  /** Test seam; production reads the documents bucket. */
  readStoredRaw?: StoredRawResultReader;
  /** Test seam; how long to wait for the source's ingestion lease. */
  leaseWaitMs?: number;
  /** Test seam; production rebuilds through the source's own adapter. */
  reparseStoredRaw?: NonNullable<SourceAdapter["reparseStoredRaw"]>;
  /** Test seam; production uses the durable decision redaction path. */
  redactDecision?: typeof redactCaseLawDecision;
  /** Test seam; production withdraws through the corpus tombstone path. */
  withdrawDocument?: typeof withdrawCaseLawDecisionDocument;
};

/** The erased decisions and the database, as holder work needs them. */
type HolderScope = Pick<
  CaseLawRedactionClaim,
  "decisionId" | "decisionIds" | "scopedDb"
>;

/** Holder work follows the same canonical group the erasure owner fenced. */
const discoverClaimHolders = async (scope: HolderScope) => {
  const groups = await mapWithConcurrency({
    items: scope.decisionIds,
    limit: 1,
    operation: async (id) =>
      await discoverDecisionSupplementHolders({
        decisionId: id,
        scopedDb: scope.scopedDb,
        consistency: "docket-fenced",
      }),
  });
  const holders = new Map<SafeId<"caseLawDecision">, SupplementHolder>();
  for (const holder of groups.flat()) {
    holders.set(holder.id, holder);
  }
  return [...holders.values()];
};

/** Whether the judgment's composed text still holds an erased decision. */
const stillHolds = async (
  scope: HolderScope,
  judgmentId: SafeId<"caseLawDecision">,
): Promise<boolean> =>
  (await discoverClaimHolders(scope)).some(({ id }) => id === judgmentId);

/**
 * How many times one claim starts a holder's withdrawal again from its mark
 * after the row changed under it (`superseded`). Past that the holder is
 * left for the erasure's retry, still withdrawn under the erasure's hold.
 */
const HOLDER_WITHDRAWAL_ATTEMPTS = 3;

/**
 * Withdraw a holder's document from its mark, starting again from a new
 * mark when the row changed before the emptying. Each mark records the
 * erasure's hold in its own transaction: at the instant it wrote, or at the
 * one it joined on a judgment already withdrawn.
 */
const withdrawFromMark = async (
  scope: HolderScope,
  judgmentId: SafeId<"caseLawDecision">,
  withdrawDocument: typeof withdrawCaseLawDecisionDocument,
): Promise<Result<"withdrawn" | "incomplete", DatabaseError>> => {
  for (let attempt = 1; attempt <= HOLDER_WITHDRAWAL_ATTEMPTS; attempt += 1) {
    const withdrawn = await withdrawDocument({
      decisionId: judgmentId,
      removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
      reason: `a supplement composed into decision ${judgmentId} was erased`,
      scopedDb: scope.scopedDb,
      recordMark: async (tx, { since }) => {
        await recordWithdrawalHoldTx(tx, {
          key: { decisionId: judgmentId, ...erasureOwner(scope) },
          since,
          state: WITHDRAWAL_HOLD_STATE.PENDING,
          now: new Date(),
        });
      },
    });
    if (Result.isError(withdrawn)) {
      return withdrawn;
    }
    switch (withdrawn.value.type) {
      case "withdrawn":
      case "not-found":
        return Result.ok("withdrawn");
      case "corpus-objects-remain":
        return Result.ok("incomplete");
      case "superseded":
        continue;
      default:
        withdrawn.value satisfies never;
        return panic(
          `Unhandled withdrawal: ${JSON.stringify(withdrawn.value)}`,
        );
    }
  }
  return Result.ok("incomplete");
};

/**
 * Take a holder's document back and its citations out, under the erasure's
 * hold, so nothing it held is served.
 */
const withholdHolder = async (
  scope: HolderScope,
  judgmentId: SafeId<"caseLawDecision">,
  withdrawDocument: typeof withdrawCaseLawDecisionDocument,
): Promise<Result<"withheld" | "incomplete", DatabaseError>> => {
  const { scopedDb } = scope;
  const withdrawn = await withdrawFromMark(scope, judgmentId, withdrawDocument);
  if (Result.isError(withdrawn)) {
    return withdrawn;
  }
  if (withdrawn.value !== "withdrawn") {
    return Result.ok("incomplete");
  }
  await runExclusiveCitationGraphTransaction(scopedDb, async (tx) => {
    // Before its citations go, while they still name its neighbours.
    await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds: [judgmentId] });
    // audit: skip — GDPR redaction; recorded in case_law_index_jobs by the erasure
    await tx
      .delete(caseLawCitations)
      .where(eq(caseLawCitations.citingDecisionId, judgmentId));
    // A link opens a version held with its text before one without, so the
    // marker is set under the resolution write.
    await writeDecisionResolution(tx, [judgmentId], async (rowTx) => {
      const write = replayWrite(
        caseLawDecisions,
        { metadata: metadataMarkedListingOnly(caseLawDecisions.metadata) },
        {
          modifiedAt: { column: caseLawDecisions.updatedAt, value: new Date() },
        },
      );
      // audit: skip — GDPR redaction; recorded in case_law_index_jobs by the erasure
      const updated = await rowTx
        .update(caseLawDecisions)
        .set(write.set)
        .where(and(write.setWhere, eq(caseLawDecisions.id, judgmentId)))
        .returning({ id: caseLawDecisions.id });
      return { value: undefined, written: writtenDecisions(updated) };
    });
  });
  return Result.ok("withheld");
};

/** Withhold holders one at a time; any holder left public is an error. */
const withholdHolders = async (
  scope: HolderScope,
  holders: readonly Pick<SupplementHolder, "id">[],
  withdrawDocument: typeof withdrawCaseLawDecisionDocument,
): Promise<Result<void, DatabaseError>> => {
  const withheld = await mapWithConcurrency({
    items: holders,
    limit: 1,
    operation: async (holder) => {
      const result = await withholdHolder(scope, holder.id, withdrawDocument);
      return { holder, result };
    },
  });
  const failedWithhold = withheld.find(({ result }) => Result.isError(result));
  if (failedWithhold !== undefined && Result.isError(failedWithhold.result)) {
    return failedWithhold.result;
  }
  const incomplete = withheld.find(
    ({ result }) => Result.isOk(result) && result.value === "incomplete",
  );
  if (incomplete !== undefined) {
    return Result.err(
      new DatabaseError({
        message: `Case-law supplement holder ${incomplete.holder.id} could not be withheld`,
      }),
    );
  }
  return Result.ok(undefined);
};

type RecomposeOutcome =
  | { type: "recomposed" }
  | { type: "withheld"; reason: string }
  | { type: "cannot-rebuild"; reason: CannotRebuildReason; detail: string };

/** Rebuild a held judgment from its own payload under the source's lease. */
const recomposeHolder = async ({
  scope,
  hold,
  readStoredRaw,
  leaseWaitMs,
  reparseOverride,
}: {
  scope: HolderScope;
  hold: WithdrawalHold;
  readStoredRaw: StoredRawResultReader | undefined;
  leaseWaitMs: number;
  reparseOverride: NonNullable<SourceAdapter["reparseStoredRaw"]> | undefined;
}): Promise<RecomposeOutcome> => {
  const { scopedDb } = scope;
  const { decisionId: judgmentId, sourceId } = hold;
  const endsWithdrawal = erasureEnd(hold);
  const source = (
    await scopedDb((tx) =>
      tx
        .select({ adapterKey: caseLawSources.adapterKey })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1),
    )
  ).at(0);
  const reparseStoredRaw =
    reparseOverride ??
    (source === undefined
      ? undefined
      : getAdapter(source.adapterKey)?.reparseStoredRaw);
  if (reparseStoredRaw === undefined) {
    return {
      type: "cannot-rebuild",
      reason: CANNOT_REBUILD_REASON.NO_REBUILDING_ADAPTER,
      detail: "its adapter cannot rebuild a stored payload",
    };
  }
  const acquisition = await runWithReplayLease({
    run: async () =>
      await withCaseLawSourceIngestionLease(
        { scopedDb, sourceId },
        async (lease) =>
          await Result.tryPromise({
            try: async (): Promise<RecomposeOutcome> => {
              const rebuilt = await rebuildStoredJudgment({
                judgmentId,
                scopedDb,
                reparseStoredRaw,
                readStoredRaw,
                endsWithdrawal,
              });
              switch (rebuilt.type) {
                case "rebuilt":
                  break;
                case "cannot-rebuild":
                  return rebuilt;
                case "unreadable":
                  return { type: "withheld", reason: rebuilt.detail };
                case "read-failed":
                  return { type: "withheld", reason: rebuilt.error.message };
                default:
                  rebuilt satisfies never;
                  return panic("Unhandled stored judgment rebuild");
              }
              await lease.beforeDatabaseMark();
              const written = await processStoredDecision({
                input: rebuilt.result,
                decisionId: judgmentId,
                endsWithdrawal,
                sourceRawS3Key: rebuilt.sourceRawS3Key,
                sourceId,
                scopedDb,
                observedAt: new Date(),
                observationOrder: await allocateSourceObservationOrder({
                  leaseToken: lease.leaseToken,
                  scopedDb,
                  sourceId,
                }),
              });
              if (written.isErr()) {
                return {
                  type: "withheld",
                  reason:
                    written.error instanceof Error
                      ? written.error.message
                      : "the rebuild failed",
                };
              }
              const writtenOutcome = written.value;
              switch (writtenOutcome.status) {
                case PROCESS_DECISION_STATUS.COMPLETE:
                  break;
                case PROCESS_DECISION_STATUS.RETRYABLE:
                  return {
                    type: "withheld",
                    reason: `retryable: ${writtenOutcome.reason}`,
                  };
                case PROCESS_DECISION_STATUS.IDENTITY_CONFLICT:
                  return {
                    type: "withheld",
                    reason: `identity-conflict: ${writtenOutcome.sourceDocumentId}`,
                  };
                default:
                  writtenOutcome satisfies never;
                  return panic("Unhandled stored decision status");
              }
              // A write can complete without landing (a newer observation owns
              // the row); only a document that no longer composes the erased
              // row, with the withdrawal over, counts.
              const landed = await scopedDb(async (tx) =>
                (
                  await tx
                    .select({ id: caseLawDecisions.id })
                    .from(caseLawDecisions)
                    .where(
                      and(
                        eq(caseLawDecisions.id, judgmentId),
                        isNotNull(caseLawDecisions.fulltext),
                      ),
                    )
                    .limit(1)
                ).at(0),
              );
              return landed !== undefined &&
                !(await stillHolds(scope, judgmentId))
                ? { type: "recomposed" }
                : {
                    type: "withheld",
                    reason: "the rebuild did not replace its document",
                  };
            },
            catch: (cause) => cause,
          }),
      ),
    waitBudgetMs: leaseWaitMs,
  });
  if (acquisition.type === "unavailable") {
    return { type: "withheld", reason: "the source's ingestion lease is held" };
  }
  const rebuiltAndWritten = acquisition.value;
  if (Result.isError(rebuiltAndWritten)) {
    return {
      type: "withheld",
      reason:
        rebuiltAndWritten.error instanceof Error
          ? rebuiltAndWritten.error.message
          : "the rebuild failed",
    };
  }
  return rebuiltAndWritten.value;
};

/** Whether the judgment is withdrawn at exactly the instant the hold names. */
const withdrawnAtHold = async (
  scopedDb: ScopedDb,
  hold: WithdrawalHold,
): Promise<boolean> =>
  (
    await scopedDb(async (tx) =>
      tx
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.id, hold.decisionId),
            timestampMatchesCasToken(
              caseLawDecisions.textWithdrawnAt,
              hold.since,
            ),
          ),
        )
        .limit(1),
    )
  ).length > 0;

type HoldWork = {
  scope: HolderScope;
  readStoredRaw: StoredRawResultReader | undefined;
  leaseWaitMs: number;
  reparseStoredRaw: NonNullable<SourceAdapter["reparseStoredRaw"]> | undefined;
  withdrawDocument: typeof withdrawCaseLawDecisionDocument;
};

/**
 * Work one of the erasure's pending holds to its end. A judgment no longer
 * withdrawn at the hold's instant was rebuilt by another owner holding it
 * there: once its composed text is checked to be free of the erased
 * decision, the hold is released. Otherwise it is rebuilt; one that cannot
 * be rebuilt from what is stored keeps its hold, typed with the reason.
 */
const settleHold = async (
  hold: WithdrawalHold,
  work: HoldWork,
): Promise<Result<ErasedSupplementHolderOutcome, DatabaseError>> => {
  const { scope } = work;
  const judgmentId = hold.decisionId;
  if (!(await withdrawnAtHold(scope.scopedDb, hold))) {
    if (!(await stillHolds(scope, judgmentId))) {
      await scope.scopedDb(
        async (tx) => await releaseEndedWithdrawalHoldTx(tx, hold),
      );
      return Result.ok({ type: "recomposed", judgmentId });
    }
    // Shown again with the erased text in it: withheld again under a hold
    // at the new instant, which this erasure works next.
    const rewithheld = await withholdHolders(
      scope,
      [{ id: judgmentId }],
      work.withdrawDocument,
    );
    if (Result.isError(rewithheld)) {
      return rewithheld;
    }
    return Result.ok({
      type: "withheld",
      judgmentId,
      reason: "its text held the erased decision again",
    });
  }
  const recomposed = await recomposeHolder({
    scope,
    hold,
    readStoredRaw: work.readStoredRaw,
    leaseWaitMs: work.leaseWaitMs,
    reparseOverride: work.reparseStoredRaw,
  });
  switch (recomposed.type) {
    case "recomposed":
      return Result.ok({ type: "recomposed", judgmentId });
    case "cannot-rebuild":
      logger.warn("case_law.erasure.judgment_cannot_rebuild", {
        judgmentId,
        reason: recomposed.reason,
        "error.detail": recomposed.detail,
      });
      await scope.scopedDb(
        async (tx) =>
          await markWithdrawalHoldCannotRebuildTx(tx, hold, recomposed.reason),
      );
      return Result.ok({
        type: "cannot-rebuild",
        judgmentId,
        reason: recomposed.reason,
      });
    case "withheld": {
      // Whatever ran while recomposition could not, a holder reported as
      // withheld is withheld when this returns.
      const rewithheld = await withholdHolders(
        scope,
        [{ id: judgmentId }],
        work.withdrawDocument,
      );
      if (Result.isError(rewithheld)) {
        return rewithheld;
      }
      return Result.ok({
        type: "withheld",
        judgmentId,
        reason: recomposed.reason,
      });
    }
    default:
      recomposed satisfies never;
      return panic("Unhandled holder recomposition");
  }
};

/** Work every pending hold the erasure has, one at a time. */
const settleHolds = async (
  work: HoldWork,
): Promise<Result<ErasedSupplementHolderOutcome[], DatabaseError>> => {
  const holds = await readOwnerWithdrawalHolds(
    work.scope.scopedDb,
    erasureOwner(work.scope),
  );
  // One at a time: each takes the citation graph lock and the source lease.
  const settled = await mapWithConcurrency({
    items: holds,
    limit: 1,
    operation: async (
      hold,
    ): Promise<Result<ErasedSupplementHolderOutcome, DatabaseError>> =>
      hold.state === WITHDRAWAL_HOLD_STATE.CANNOT_REBUILD &&
      hold.cannotRebuildReason !== null
        ? Result.ok({
            type: "cannot-rebuild",
            judgmentId: hold.decisionId,
            reason: hold.cannotRebuildReason,
          })
        : await settleHold(hold, work),
  });
  const failed = settled.find((outcome) => Result.isError(outcome));
  if (failed !== undefined && Result.isError(failed)) {
    return failed;
  }
  return Result.ok(
    settled.flatMap((outcome) => (Result.isOk(outcome) ? [outcome.value] : [])),
  );
};

/**
 * Redact a decision, then take the erased text out of every judgment that
 * composed it as a supplement. See the module comment.
 */
export const redactCaseLawDecisionWithSupplementHolders = async ({
  decisionId,
  reason,
  scopedDb,
  readStoredRaw,
  leaseWaitMs = HOLDER_LEASE_WAIT_MS,
  reparseStoredRaw,
  redactDecision = redactCaseLawDecision,
  withdrawDocument = withdrawCaseLawDecisionDocument,
  evidence,
  retryItem,
  deferRecoverySettlement = false,
}: RedactWithSupplementHoldersOptions): Promise<
  Result<RedactWithSupplementHoldersOutcome, DatabaseError>
> => {
  let acceptedClaim: CaseLawRedactionClaim | undefined;
  const redaction = await redactDecision({
    decisionId,
    reason,
    scopedDb,
    evidence,
    retryItem,
    prepareSupplementHolders: async (claim) => {
      acceptedClaim = claim;
      return await withholdHolders(
        claim,
        await discoverClaimHolders(claim),
        withdrawDocument,
      );
    },
  });
  if (Result.isError(redaction)) {
    return redaction;
  }
  if (
    redaction.value.type === "not-found" ||
    redaction.value.type === "superseded"
  ) {
    // Holds are written only after the redaction committed, which neither of
    // these reaches; a hold an earlier run left is worked all the same.
    const settled = await settleHolds({
      scope: { decisionId, decisionIds: [decisionId], scopedDb },
      readStoredRaw,
      leaseWaitMs,
      reparseStoredRaw,
      withdrawDocument,
    });
    if (Result.isError(settled)) {
      return settled;
    }
    return Result.ok({
      redaction: redaction.value,
      holders: settled.value,
      holdsSettled: !ownerHasOpenHolds(
        await readOwnerWithdrawalHolds(scopedDb, erasureOwner({ decisionId })),
      ),
    });
  }
  const claim =
    acceptedClaim ?? panic("Erasure completed without its holder claim");
  // A judgment written while the redaction ran can have composed the erased
  // row after the discovery above, including a holder republished after its
  // first withdrawal. With the tombstone committed, discovery under the docket
  // lock finds every current holder; no later write keeps the erased row.
  const currentWithheld = await withholdHolders(
    claim,
    await discoverClaimHolders(claim),
    withdrawDocument,
  );
  if (Result.isError(currentWithheld)) {
    return currentWithheld;
  }
  const settled = await settleHolds({
    scope: claim,
    readStoredRaw,
    leaseWaitMs,
    reparseStoredRaw,
    withdrawDocument,
  });
  if (Result.isError(settled)) {
    return settled;
  }
  // Complete only from the durable holds: none of this erasure's may still be
  // pending. An empty discovery is never enough on its own.
  const holdsSettled = !ownerHasOpenHolds(
    await readOwnerWithdrawalHolds(claim.scopedDb, erasureOwner(claim)),
  );
  const ownedRecovery =
    redaction.value.type === "redacted" &&
    redaction.value.legacyRaw !== "pending" &&
    holdsSettled &&
    claim.recovery.type === "owned"
      ? claim.recovery
      : undefined;
  if (ownedRecovery !== undefined && !deferRecoverySettlement) {
    await claim.scopedDb(
      async (tx) => await clearOwnedErasureRecoveryTx(tx, ownedRecovery),
    );
  }
  return Result.ok({
    redaction: redaction.value,
    ...(ownedRecovery !== undefined && deferRecoverySettlement
      ? { ownedRecovery }
      : {}),
    holders: settled.value,
    holdsSettled,
  });
};
