// parser-output-unchanged: [case-law-citations] the admitted mode is kept in a WeakMap keyed by the transaction; extracted citations are unchanged.
// parser-output-unchanged: [case-law-citations] transaction runner only; extraction output unchanged
import { panic } from "better-result";
import type { Result } from "better-result";
import type { SQL } from "drizzle-orm";

import {
  lockCitationGraphGate,
  lockCitationGraphGateWithin,
  tryLockCitationGraphGate,
} from "@/api/lib/db/aggregate-lock";
import {
  runTransactionAfter,
  runTransactionIfAfter,
  type TransactionRunner,
} from "@/api/lib/db/fenced-transaction";
import { transactionResult } from "@/api/lib/db/transaction-abort";
import { isLocalTestRun } from "@/api/runtime-mode";

/*
 * The citation graph: decisions, their identifiers and aliases, citations and
 * the queued changes (arrivals, host reopens) that re-resolve them. Every
 * transaction that writes it is admitted here, before any of its row locks.
 *
 * Exclusive admission, by type: the standing walk and its arrival drain,
 * host reopen pages, held-decision matching and attachment, publisher
 * removal, absorption and erasure, identifier backfills, repairs and every
 * writer of citations matched by folded columns. They decide from rows
 * another writer could be adding, or rewrite keys many citations share. The
 * walk, its drains and host reopen pages wait in the lock queue for a
 * bounded time, so writers that keep arriving cannot starve them. A
 * transaction admitted shared is never admitted exclusive: the exclusive
 * work opens its own transaction.
 *
 * Ordinary admission: a decision row write, a decision's own citations, the
 * drain of the arrivals one write queued, a polarity label. Exclusive today;
 * shared once every ordinary writer locks the resolution keys it touches.
 *
 * What the graph promises: no lost invalidation, and convergence after drain.
 * A writer that adds, removes or moves a resolution key queues that change
 * in its own transaction. A citation's stored outcome may lag a write that
 * commits beside it, but once the queued changes of committed writes are
 * drained, every citation equals a fresh resolution.
 */

type CitationGraphExecutor = {
  execute: (query: SQL) => Promise<unknown>;
};

declare const CITATION_GRAPH_HELD: unique symbol;

type CitationGraphGateMode = "shared" | "exclusive";
let graphGateMode: CitationGraphGateMode = "exclusive";

/**
 * Admits ordinary graph writers shared for the rest of a test and returns
 * the restore function, so race tests can prove a protocol that does not
 * lean on the exclusive gate. Processes outside a test run keep it exclusive.
 */
export const setCitationGraphGateModeForTesting = (
  mode: CitationGraphGateMode,
): (() => void) => {
  if (!isLocalTestRun()) {
    panic(
      "setCitationGraphGateModeForTesting is only available to local test runs.",
    );
  }
  const previous = graphGateMode;
  graphGateMode = mode;
  return () => {
    graphGateMode = previous;
  };
};

/**
 * A transaction admitted before any decision, identifier or citation row
 * lock. Its mode is what the admission guarantees: an ordinary writer's is
 * either, so only an exclusive admission satisfies an exclusive parameter.
 */
export type CitationGraphTransaction<
  TTx extends CitationGraphExecutor = CitationGraphExecutor,
  Mode extends CitationGraphGateMode = CitationGraphGateMode,
> = TTx & { readonly [CITATION_GRAPH_HELD]: Mode };

/** Work only an exclusive admission may run: see the exclusive list above. */
export type ExclusiveCitationGraphTransaction<
  TTx extends CitationGraphExecutor = CitationGraphExecutor,
> = CitationGraphTransaction<TTx, "exclusive">;

/**
 * Admit graph work before any domain row lock. Scoped and root factories begin
 * a transaction here. Adaptive maintenance may adapt its existing transaction
 * after admission/checkpoint work, provided it has touched no decision,
 * identifier or citation rows; those control rows are outside the graph.
 *
 * The gate comes before a fence the runner enters (`fenceTransactions`), so a
 * fenced writer holds its source row only once it holds the graph.
 */
export const runCitationGraphTransaction = async <
  TTx extends CitationGraphExecutor,
  T,
>(
  transact: TransactionRunner<TTx>,
  run: (tx: CitationGraphTransaction<TTx>) => Promise<T>,
): Promise<T> => {
  const mode = graphGateMode;
  return await runTransactionAfter(
    transact,
    async (tx) => {
      if (heldModeOf(tx) !== "exclusive") {
        await lockCitationGraphGate({ tx, mode });
      }
    },
    async (tx) =>
      await run(brand(tx, heldModeOf(tx) === "exclusive" ? "exclusive" : mode)),
  );
};

/**
 * `runCitationGraphTransaction` for work that refuses with a typed failure:
 * an err rolls the whole transaction back and comes back as the result
 * (`transactionResult`).
 */
export const runCitationGraphResultTransaction = async <
  TTx extends CitationGraphExecutor,
  R extends Result<unknown, unknown>,
>(
  transact: TransactionRunner<TTx>,
  run: (tx: CitationGraphTransaction<TTx>) => Promise<R>,
) =>
  await transactionResult(
    async (body) => await runCitationGraphTransaction(transact, body),
    run,
  );

/** The mode each admitted transaction holds, keyed by the handle itself. */
const heldModes = new WeakMap<object, CitationGraphGateMode>();

const heldModeOf = (tx: object): CitationGraphGateMode | undefined =>
  heldModes.get(tx);

const isHeldIn = <
  TTx extends CitationGraphExecutor,
  Mode extends CitationGraphGateMode,
>(
  tx: TTx,
  mode: Mode,
): tx is CitationGraphTransaction<TTx, Mode> => heldModeOf(tx) === mode;

const brand = <
  TTx extends CitationGraphExecutor,
  Mode extends CitationGraphGateMode,
>(
  tx: TTx,
  mode: Mode,
): CitationGraphTransaction<TTx, Mode> => {
  heldModes.set(tx, mode);
  if (!isHeldIn(tx, mode)) {
    return panic("The citation graph admission was not recorded");
  }
  return tx;
};

/**
 * A transaction admitted shared cannot then be admitted exclusive: two of them
 * would each wait for the other's shared hold. Exclusive work opens its own
 * transaction instead.
 */
const refuseUpgrade = (tx: object): void => {
  if (heldModeOf(tx) === "shared") {
    panic(
      "A shared citation graph transaction asked for exclusive admission; run the exclusive work in its own transaction.",
    );
  }
};

/**
 * Admit graph work that no other graph transaction may run beside, whatever
 * mode ordinary writers take: a writer that decides from the absence of rows
 * another writer could be inserting.
 */
export const runExclusiveCitationGraphTransaction = async <
  TTx extends CitationGraphExecutor,
  T,
>(
  transact: TransactionRunner<TTx>,
  run: (tx: CitationGraphTransaction<TTx, "exclusive">) => Promise<T>,
): Promise<T> =>
  await runExclusiveCitationGraphTransactionAfter(
    transact,
    async () => await Promise.resolve(),
    run,
  );

/**
 * `runExclusiveCitationGraphTransaction` for work that refuses with a typed
 * failure: an err rolls the whole transaction back and comes back as the
 * result (`transactionResult`).
 */
export const runExclusiveCitationGraphResultTransaction = async <
  TTx extends CitationGraphExecutor,
  R extends Result<unknown, unknown>,
>(
  transact: TransactionRunner<TTx>,
  run: (tx: CitationGraphTransaction<TTx, "exclusive">) => Promise<R>,
) =>
  await transactionResult(
    async (body) => await runExclusiveCitationGraphTransaction(transact, body),
    run,
  );

/**
 * `runExclusiveCitationGraphTransaction` for work that first takes locks
 * ranked before the graph (`CASE_LAW_CORPUS_LOCK_ORDER`): `before` runs in
 * the same transaction ahead of the gate and may take only those, so the
 * transaction does not hold the graph while it waits for them.
 */
export const runExclusiveCitationGraphTransactionAfter = async <
  TTx extends CitationGraphExecutor,
  T,
>(
  transact: TransactionRunner<TTx>,
  before: (tx: TTx) => Promise<void>,
  run: (tx: CitationGraphTransaction<TTx, "exclusive">) => Promise<T>,
): Promise<T> =>
  await runTransactionAfter(
    transact,
    async (tx) => {
      refuseUpgrade(tx);
      await before(tx);
      await lockCitationGraphGate({ tx, mode: "exclusive" });
    },
    async (tx) => await run(brand(tx, "exclusive")),
  );

/**
 * How long a standing walk or drain waits in the lock queue for the graph.
 * Queued, it goes ahead of writers that arrive after it; past this it
 * declines and its next pass queues again.
 */
const CITATION_GRAPH_EXCLUSIVE_WAIT_MS = 5000;

/**
 * Admit a standing walk, drain or host reopen page exclusive, waiting its
 * turn in the lock queue; null when the graph stays held past the wait,
 * before the runner enters a fence and before the work reads or writes a row.
 * The transaction may already hold control rows outside the graph, never a
 * graph row or a lock a graph writer takes: it waits while holding them.
 * `waitMs` is for tests that hold the queue open on purpose.
 */
export const queueCitationGraphTransaction = async <
  TTx extends CitationGraphExecutor,
  T,
>(
  transact: TransactionRunner<TTx>,
  run: (tx: CitationGraphTransaction<TTx, "exclusive">) => Promise<T>,
  { waitMs = CITATION_GRAPH_EXCLUSIVE_WAIT_MS }: { waitMs?: number } = {},
): Promise<T | null> =>
  await runTransactionIfAfter(
    transact,
    async (tx) => {
      refuseUpgrade(tx);
      return await lockCitationGraphGateWithin({ tx, waitMs });
    },
    async (tx) => await run(brand(tx, "exclusive")),
  );

/**
 * Admit exclusive only if the graph is free now; null otherwise. For a
 * transaction that already holds a row a graph writer may lock, which must
 * not wait for the graph while holding it.
 */
export const tryCitationGraphTransaction = async <
  TTx extends CitationGraphExecutor,
  T,
>(
  transact: TransactionRunner<TTx>,
  run: (tx: CitationGraphTransaction<TTx, "exclusive">) => Promise<T>,
): Promise<T | null> =>
  await transact(async (tx) => {
    refuseUpgrade(tx);
    if (!(await tryLockCitationGraphGate(tx))) {
      return null;
    }
    return await run(brand(tx, "exclusive"));
  });
