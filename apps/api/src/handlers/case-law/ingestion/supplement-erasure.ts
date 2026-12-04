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
 * Each holder is first withheld: its document is taken back through the
 * corpus stores, the citations extracted from it are dropped, and it is
 * marked as holding no document, which is what the repair lane re-asks the
 * publisher for. It is then rebuilt from its own stored payload under the
 * source's ingestion lease, which composes the supplements that remain.
 * Should the payload not be readable, or the lease not be free in time, the
 * holder stays withheld until the repair lane or a later run rebuilds it:
 * the erased text is never left public.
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
  caseLawRemovalReconciliationItems,
  caseLawSources,
} from "@/api/db/schema";
import { runCitationGraphTransaction } from "@/api/handlers/case-law/citation-graph-transaction";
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
import { readStoredRawFromS3 } from "@/api/handlers/case-law/ingestion/pipeline/stored-raw";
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
import { replayWrite } from "@/api/lib/case-law/replay-write";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import type { RemovalEvidence } from "@/api/lib/legal-search/removal-evidence";
import {
  readErasureHolderWithdrawals,
  recordErasureHolderWithdrawalTx,
} from "@/api/lib/legal-search/removal-reconciliation-store";
import type { RemovalRetryItem } from "@/api/lib/legal-search/removal-reconciliation-store";

/** Module-private, so only this module constructs an `ErasureWithdrawalEnd`. */
const ERASURE_WITHDRAWAL: unique symbol = Symbol("erasureWithdrawalEnd");

/**
 * Lets the rebuild of a judgment this erasure withdrew end that withdrawal
 * and no other: the instant it wrote, on that judgment
 * (`OwnWithdrawalEnd` in pipeline/types.ts).
 */
export type ErasureWithdrawalEnd = {
  readonly [ERASURE_WITHDRAWAL]: true;
  readonly decisionId: SafeId<"caseLawDecision">;
  readonly since: TimestampCasToken;
};

/**
 * The withdrawal instant this erasure wrote, by holding judgment; kept in
 * the accepted erasure's durable work, so a resumed run carries it.
 */
type HolderWithdrawals = Map<string, TimestampCasToken>;

/** How long a run waits for a crawl to release the source's lease. */
const HOLDER_LEASE_WAIT_MS = 2 * 60 * 1000;

/** What became of one judgment that held the erased text. */
type ErasedSupplementHolderOutcome =
  /** Rebuilt from its own payload without the erased supplement. */
  | { type: "recomposed"; judgmentId: SafeId<"caseLawDecision"> }
  /**
   * Its document is taken back and it awaits a rebuild by the repair lane
   * or a later run: the payload could not be read, or the lease was busy.
   */
  | { type: "withheld"; judgmentId: SafeId<"caseLawDecision">; reason: string };

export type RedactWithSupplementHoldersOutcome = {
  redaction: RedactCaseLawDecisionOutcome;
  holders: ErasedSupplementHolderOutcome[];
};

type RedactWithSupplementHoldersOptions = {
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

/** Holder work follows the same canonical group the erasure owner fenced. */
const discoverClaimHolders = async (claim: CaseLawRedactionClaim) => {
  const groups = await mapWithConcurrency({
    items: claim.decisionIds,
    limit: 1,
    operation: async (id) =>
      await discoverDecisionSupplementHolders({
        decisionId: id,
        scopedDb: claim.scopedDb,
        consistency: "docket-fenced",
      }),
  });
  const holders = new Map<SafeId<"caseLawDecision">, SupplementHolder>();
  for (const holder of groups.flat()) {
    holders.set(holder.id, holder);
  }
  return [...holders.values()];
};

/**
 * How many times one claim starts a holder's withdrawal again from its mark
 * after the row changed under it (`superseded`). Past that the holder is
 * left for the erasure's retry, still under the withdrawal the last mark
 * wrote.
 */
const HOLDER_WITHDRAWAL_ATTEMPTS = 3;

/**
 * Withdraw a holder's document from its mark, starting again from a new
 * mark when the row changed before the emptying. Each mark records its
 * instant in the erasure's retry item when the withdrawal is the erasure's.
 */
const withdrawFromMark = async (
  claim: CaseLawRedactionClaim,
  judgmentId: SafeId<"caseLawDecision">,
  withdrawDocument: typeof withdrawCaseLawDecisionDocument,
  own: HolderWithdrawals,
): Promise<Result<"withdrawn" | "incomplete", DatabaseError>> => {
  for (let attempt = 1; attempt <= HOLDER_WITHDRAWAL_ATTEMPTS; attempt += 1) {
    const marked: { since: TimestampCasToken | null } = { since: null };
    const withdrawn = await withdrawDocument({
      decisionId: judgmentId,
      removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
      reason: `a supplement composed into decision ${judgmentId} was erased`,
      scopedDb: claim.scopedDb,
      recordMark: async (tx, { previous, since }) => {
        // Ours when the text was shown, or when the withdrawal it was under
        // is one this erasure wrote; a holder already withdrawn otherwise
        // stays so. Tokens are read in the same database, so equal text is
        // the same instant; a mismatch only leaves the holder withheld.
        const ours = previous === null || previous === own.get(judgmentId);
        marked.since = ours ? since : null;
        await recordErasureHolderWithdrawalTx(tx, {
          decisionId: claim.decisionId,
          holderId: judgmentId,
          since: marked.since,
        });
      },
    });
    if (marked.since === null) {
      own.delete(judgmentId);
    } else {
      own.set(judgmentId, marked.since);
    }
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
 * Take a holder's document back and mark it as holding none, so nothing it
 * held is served and the repair lane asks for it again.
 */
const withholdHolder = async (
  claim: CaseLawRedactionClaim,
  judgmentId: SafeId<"caseLawDecision">,
  withdrawDocument: typeof withdrawCaseLawDecisionDocument,
  own: HolderWithdrawals,
): Promise<Result<"withheld" | "incomplete", DatabaseError>> => {
  const { scopedDb } = claim;
  const withdrawn = await withdrawFromMark(
    claim,
    judgmentId,
    withdrawDocument,
    own,
  );
  if (Result.isError(withdrawn)) {
    return withdrawn;
  }
  if (withdrawn.value !== "withdrawn") {
    return Result.ok("incomplete");
  }
  await runCitationGraphTransaction(scopedDb, async (tx) => {
    // audit: skip — GDPR redaction; recorded in case_law_index_jobs by the erasure
    await tx
      .delete(caseLawCitations)
      .where(eq(caseLawCitations.citingDecisionId, judgmentId));
    const write = replayWrite(
      caseLawDecisions,
      { metadata: metadataMarkedListingOnly(caseLawDecisions.metadata) },
      { modifiedAt: { column: caseLawDecisions.updatedAt, value: new Date() } },
    );
    // audit: skip — GDPR redaction; recorded in case_law_index_jobs by the erasure
    await tx
      .update(caseLawDecisions)
      .set(write.set)
      .where(and(write.setWhere, eq(caseLawDecisions.id, judgmentId)));
  });
  return Result.ok("withheld");
};

/** Withhold holders one at a time; any holder left public is an error. */
const withholdHolders = async (
  claim: CaseLawRedactionClaim,
  holders: readonly SupplementHolder[],
  withdrawDocument: typeof withdrawCaseLawDecisionDocument,
  own: HolderWithdrawals,
): Promise<Result<void, DatabaseError>> => {
  const withheld = await mapWithConcurrency({
    items: holders,
    limit: 1,
    operation: async (holder) => {
      const result = await withholdHolder(
        claim,
        holder.id,
        withdrawDocument,
        own,
      );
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

/** Rebuild a withheld holder from its own payload under the source's lease. */
const recomposeHolder = async ({
  claim,
  judgmentId,
  endsWithdrawal,
  sourceId,
  readStoredRaw,
  leaseWaitMs,
  reparseOverride,
}: {
  claim: CaseLawRedactionClaim;
  judgmentId: SafeId<"caseLawDecision">;
  endsWithdrawal: ErasureWithdrawalEnd;
  sourceId: SafeId<"caseLawSource">;
  readStoredRaw: StoredRawResultReader;
  leaseWaitMs: number;
  reparseOverride: NonNullable<SourceAdapter["reparseStoredRaw"]> | undefined;
}): Promise<{ type: "recomposed" } | { type: "withheld"; reason: string }> => {
  const { scopedDb } = claim;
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
      type: "withheld",
      reason: "its adapter cannot rebuild a stored payload",
    };
  }
  const acquisition = await runWithReplayLease({
    run: async () =>
      await withCaseLawSourceIngestionLease(
        { scopedDb, sourceId },
        async (lease) =>
          await Result.tryPromise({
            try: async () => {
              const rebuilt = await rebuildStoredJudgment({
                judgmentId,
                scopedDb,
                reparseStoredRaw,
                readStoredRaw,
                endsWithdrawal,
              });
              if (rebuilt.type === "unreadable") {
                return { type: "withheld" as const, reason: rebuilt.detail };
              }
              if (rebuilt.type === "read-failed") {
                return {
                  type: "withheld" as const,
                  reason: rebuilt.error.message,
                };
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
                  type: "withheld" as const,
                  reason:
                    written.error instanceof Error
                      ? written.error.message
                      : "the rebuild failed",
                };
              }
              if (written.value.status !== PROCESS_DECISION_STATUS.COMPLETE) {
                return {
                  type: "withheld" as const,
                  reason: `retryable: ${written.value.reason}`,
                };
              }
              // A write can complete without landing (a newer observation owns the
              // row); only a document that no longer composes the erased row counts.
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
              const holders = await discoverClaimHolders(claim);
              const stillHolds = holders.some(({ id }) => id === judgmentId);
              return landed !== undefined && !stillHolds
                ? { type: "recomposed" as const }
                : {
                    type: "withheld" as const,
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

/**
 * Redact a decision, then take the erased text out of every judgment that
 * composed it as a supplement. See the module comment.
 */
export const redactCaseLawDecisionWithSupplementHolders = async ({
  decisionId,
  scopedDb,
  readStoredRaw = readStoredRawFromS3,
  leaseWaitMs = HOLDER_LEASE_WAIT_MS,
  reparseStoredRaw,
  redactDecision = redactCaseLawDecision,
  withdrawDocument = withdrawCaseLawDecisionDocument,
  evidence,
  retryItem,
}: RedactWithSupplementHoldersOptions): Promise<
  Result<RedactWithSupplementHoldersOutcome, DatabaseError>
> => {
  let acceptedClaim: CaseLawRedactionClaim | undefined;
  let discovered: SupplementHolder[] = [];
  const own: HolderWithdrawals = new Map();
  const redaction = await redactDecision({
    decisionId,
    scopedDb,
    evidence,
    retryItem,
    prepareSupplementHolders: async (claim) => {
      acceptedClaim = claim;
      for (const [holderId, since] of await readErasureHolderWithdrawals(
        claim.scopedDb,
        claim.decisionId,
      )) {
        own.set(holderId, since);
      }
      discovered = await discoverClaimHolders(claim);
      return await withholdHolders(claim, discovered, withdrawDocument, own);
    },
  });
  if (Result.isError(redaction)) {
    return redaction;
  }
  if (
    redaction.value.type === "not-found" ||
    redaction.value.type === "superseded"
  ) {
    return Result.ok({ redaction: redaction.value, holders: [] });
  }
  const claim =
    acceptedClaim ?? panic("Erasure completed without its holder claim");
  // A judgment written while the redaction ran can have composed the erased
  // row after the discovery above, including a holder republished after its
  // first withdrawal. With the tombstone committed, discovery under the docket
  // lock finds every current holder; no later write keeps the erased row.
  const current = await discoverClaimHolders(claim);
  const currentWithheld = await withholdHolders(
    claim,
    current,
    withdrawDocument,
    own,
  );
  if (Result.isError(currentWithheld)) {
    return currentWithheld;
  }
  const holders = [
    ...discovered,
    ...current.filter(
      (holder) => !discovered.some(({ id }) => id === holder.id),
    ),
  ];
  // One at a time: each takes the citation graph lock and the source lease.
  const settled = await mapWithConcurrency({
    items: holders,
    limit: 1,
    operation: async (
      holder,
    ): Promise<Result<ErasedSupplementHolderOutcome, DatabaseError>> => {
      const since = own.get(holder.id);
      const recomposed =
        since === undefined
          ? {
              type: "withheld" as const,
              reason: "it was withdrawn before this erasure",
            }
          : await recomposeHolder({
              claim,
              judgmentId: holder.id,
              endsWithdrawal: {
                [ERASURE_WITHDRAWAL]: true,
                decisionId: holder.id,
                since,
              },
              sourceId: holder.sourceId,
              readStoredRaw,
              leaseWaitMs,
              reparseOverride: reparseStoredRaw,
            });
      if (recomposed.type === "recomposed") {
        return Result.ok({ type: "recomposed", judgmentId: holder.id });
      }
      // Whatever ran while recomposition could not, a holder reported as
      // withheld is withheld when this returns.
      const rewithheld = await withholdHolders(
        claim,
        [holder],
        withdrawDocument,
        own,
      );
      if (Result.isError(rewithheld)) {
        return rewithheld;
      }
      return Result.ok({
        type: "withheld",
        judgmentId: holder.id,
        reason: recomposed.reason,
      });
    },
  });
  const failed = settled.find((outcome) => Result.isError(outcome));
  if (failed !== undefined && Result.isError(failed)) {
    return failed;
  }
  if (
    redaction.value.type === "redacted" &&
    settled.every(
      (outcome) => outcome.isOk() && outcome.value.type === "recomposed",
    ) &&
    claim.recovery.type === "owned"
  ) {
    const { id: retryId, attempts } = claim.recovery;
    await claim.scopedDb(async (tx) => {
      // audit: skip - retires only this erasure's completed recovery obligation.
      await tx
        .delete(caseLawRemovalReconciliationItems)
        .where(
          and(
            eq(caseLawRemovalReconciliationItems.id, retryId),
            eq(caseLawRemovalReconciliationItems.attempts, attempts),
          ),
        );
    });
  }
  return Result.ok({
    redaction: redaction.value,
    holders: settled.flatMap((outcome) =>
      Result.isOk(outcome) ? [outcome.value] : [],
    ),
  });
};
