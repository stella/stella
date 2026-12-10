// parser-output-unchanged: document ownership and its deadline timer do not alter parsing.
import { Result, TaggedError } from "better-result";
import { eq, sql } from "drizzle-orm";

import type { WithTimeoutScheduler } from "@stll/concurrency/with-timeout";

import { abortTransaction, type ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { lockCaseLawSourceOwnership } from "@/api/lib/db/aggregate-lock";
import { openCorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import type {
  CorpusPackBatch,
  CorpusPackBatchOptions,
} from "@/api/lib/legal-search/corpus-pack-batch";
import { withTimeout } from "@/api/lib/with-timeout";

class DeferredDocumentOwnershipLostError extends TaggedError(
  "DeferredDocumentOwnershipLostError",
)<{ message: string }> {}

export const isDeferredDocumentOwnershipLost = (error: unknown): boolean => {
  if (DeferredDocumentOwnershipLostError.is(error)) {
    return true;
  }
  return typeof error === "object" && error !== null && "cause" in error
    ? isDeferredDocumentOwnershipLost(error.cause)
    : false;
};

class DeferredDocumentFenceError extends TaggedError(
  "DeferredDocumentFenceError",
)<{ message: string }> {}

const ownership = Symbol("deferredDocumentSourceOwnership");

export type DeferredDocumentSourceFence = {
  readonly [ownership]: true;
  readonly sourceId: SafeId<"caseLawSource">;
  /**
   * Transactions that take no citation graph admission. Each holds the source
   * before it runs, so it takes only locks ranked after the source
   * (`CASE_LAW_CORPUS_LOCK_ORDER`): decision rows and upload reservations.
   */
  readonly scopedDb: ScopedDb;
  /**
   * Transactions admitted to the citation graph: the gate first, then the
   * source, the order every graph writer takes them in. A graph transaction
   * opened on `scopedDb` would hold the source while waiting for the gate,
   * which the lock order refuses.
   */
  readonly graphDb: <T>(
    run: (tx: CitationGraphTransaction<Transaction>) => Promise<T>,
  ) => Promise<T>;
  /**
   * A corpus pack batch for this document. Its address reservations and
   * their cleanup write nothing the source owns and lock the upload's
   * addresses, which rank before the source, so the fence runs them without
   * its ownership check; each entry's settlement goes through `graphDb`,
   * which checks it, and the transfer under `beforeRemoteEffect`. The batch
   * is the only way into that runner: the fence hands out no transaction
   * that skips the check.
   */
  readonly openCorpusPackBatch: (
    options: Omit<CorpusPackBatchOptions, "scopedDb">,
  ) => CorpusPackBatch;
  readonly signal: AbortSignal;
  /** The decision-merge generation this ownership started under. */
  readonly mergeEpoch: bigint;
  /** Refuses once a decision merge holds or has held the source. */
  assertOwned: () => Promise<void>;
  beforeRemoteEffect: <T>(effect: () => Promise<T>) => Promise<T>;
};

export type DeferredDocumentOwnershipRefusal =
  { status: "busy" } | { status: "lost" };

type WithDeferredDocumentSourceOwnershipOptions<T> = {
  decisionId: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
  signal?: AbortSignal;
  timeoutMs: number;
  /** Starts the deadline timer; tests inject one to fire it at a chosen point. */
  scheduleTimeout?: WithTimeoutScheduler;
  /**
   * The generation an earlier ownership claimed the decision under; a merge
   * completed since then makes that claim's snapshot stale.
   */
  expectedMergeEpoch?: bigint;
  operation: (fence: DeferredDocumentSourceFence) => Promise<T>;
};

const liveDecisionMergeLease = sql<boolean>`
  ${eq(caseLawSources.ingestionLeasePurpose, "decision-merge")}
  AND ${caseLawSources.ingestionLeaseToken} IS NOT NULL
  AND ${caseLawSources.ingestionLeaseExpiresAt} > clock_timestamp()
`;

/** Hold the source row exclusively, then read its merge ownership. */
const lockSourceOwnership = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
) => {
  if (!(await lockCaseLawSourceOwnership({ tx, sourceId }))) {
    return undefined;
  }
  return (
    await tx
      .select({
        id: caseLawSources.id,
        mergeLease: liveDecisionMergeLease,
        mergeEpoch: caseLawSources.decisionMergeEpoch,
      })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId))
  ).at(0);
};

/**
 * All database effects validate ownership while holding the source row, and
 * every check validates the source's decision-merge generation across remote
 * effects. Acquisition runs within the operation's deadline.
 */
export const withDeferredDocumentSourceOwnership = async <T>({
  decisionId,
  scopedDb,
  signal,
  timeoutMs,
  scheduleTimeout,
  expectedMergeEpoch,
  operation,
}: WithDeferredDocumentSourceOwnershipOptions<T>): Promise<
  | { status: "completed"; value: T }
  | { status: "missing" }
  | DeferredDocumentOwnershipRefusal
> => {
  signal?.throwIfAborted();
  const readOwnership = async () =>
    await scopedDb(async (tx) => {
      const decision = (
        await tx
          .select({ sourceId: caseLawDecisions.sourceId })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, decisionId))
          .limit(1)
      ).at(0);
      if (decision === undefined) {
        return { status: "missing" } as const;
      }
      const source = await lockSourceOwnership(tx, decision.sourceId);
      if (source === undefined) {
        return { status: "missing" } as const;
      }
      return source.mergeLease
        ? ({ status: "busy" } as const)
        : ({
            status: "ready",
            sourceId: source.id,
            mergeEpoch: source.mergeEpoch,
          } as const);
    });
  let state: "active" | "closed" = "active";
  try {
    const result = await Result.tryPromise({
      try: async () =>
        await withTimeout(
          async (operationSignal) => {
            const initial = await readOwnership();
            operationSignal.throwIfAborted();
            if (initial.status !== "ready") {
              return initial;
            }
            if (
              expectedMergeEpoch !== undefined &&
              initial.mergeEpoch !== expectedMergeEpoch
            ) {
              return { status: "lost" } as const;
            }
            const assertActive = () => {
              operationSignal.throwIfAborted();
              if (state === "closed") {
                abortTransaction(
                  new DeferredDocumentFenceError({
                    message: "Document ownership is closed",
                  }),
                );
              }
            };
            const assertNoMerge = async (tx: Transaction) => {
              const owner = await lockSourceOwnership(tx, initial.sourceId);
              if (owner === undefined) {
                abortTransaction(
                  new DeferredDocumentFenceError({
                    message: "Document source is missing",
                  }),
                );
              }
              if (owner.mergeLease || owner.mergeEpoch !== initial.mergeEpoch) {
                abortTransaction(
                  new DeferredDocumentOwnershipLostError({
                    message: "Document source entered decision merge",
                  }),
                );
              }
            };
            const fenced = async <TTx extends Transaction, TValue>(
              tx: TTx,
              run: (tx: TTx) => Promise<TValue>,
            ): Promise<TValue> => {
              assertActive();
              await assertNoMerge(tx);
              const value = await run(tx);
              assertActive();
              await assertNoMerge(tx);
              assertActive();
              return value;
            };
            const fencedDb: ScopedDb = async (run) => {
              assertActive();
              return await scopedDb(async (tx) => await fenced(tx, run));
            };
            const fencedGraphDb: DeferredDocumentSourceFence["graphDb"] =
              async (run) => {
                assertActive();
                return await runCitationGraphTransaction(
                  scopedDb,
                  async (tx) => await fenced(tx, run),
                );
              };
            const assertOwned = async () => {
              assertActive();
              await scopedDb(async (tx) => {
                await assertNoMerge(tx);
              });
            };
            const fence: DeferredDocumentSourceFence = {
              [ownership]: true,
              sourceId: initial.sourceId,
              mergeEpoch: initial.mergeEpoch,
              scopedDb: fencedDb,
              graphDb: fencedGraphDb,
              openCorpusPackBatch: (options) =>
                openCorpusPackBatch({
                  ...options,
                  scopedDb: async (run) => {
                    assertActive();
                    return await scopedDb(run);
                  },
                }),
              signal: operationSignal,
              assertOwned,
              beforeRemoteEffect: async (effect) => {
                await assertOwned();
                const value = await effect();
                await assertOwned();
                return value;
              },
            };
            return {
              status: "completed",
              value: await operation(fence),
            } as const;
          },
          {
            label: "caseLaw.deferredDocumentOwnership",
            timeoutMs,
            signal,
            scheduleTimeout,
          },
        ),
      catch: (error) => error,
    });
    if (Result.isError(result)) {
      if (isDeferredDocumentOwnershipLost(result.error)) {
        return { status: "lost" };
      }
      abortTransaction(result.error);
    }
    return result.value;
  } finally {
    state = "closed";
  }
};
