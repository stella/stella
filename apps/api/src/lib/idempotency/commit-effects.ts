import { panic, Result } from "better-result";

import { pushEach } from "@stll/collections";

import { contextStore } from "@/api/lib/async-context/context-stores";

/**
 * A side effect owed only once a write is durable: a notification fan-out, a
 * search-repair nudge, a realtime broadcast, a job another process acts on. It
 * must not throw; asynchronous work inside it stays detached and captured.
 */
type CommitEffect = () => void;

type QueuedEffect = {
  effect: CommitEffect;
  /**
   * Runs once the scope ends even if it rolls back: detached work, and the
   * effects of an independent transaction that committed on its own.
   */
  afterRollbackToo: boolean;
};

type CommitEffectScope = {
  state: "open" | "committed" | "rolled-back";
  effects: QueuedEffect[];
  /** The scope this one hands its effects to, if it was opened inside one. */
  parent: CommitEffectScope | undefined;
};

const commitEffectScope = contextStore<CommitEffectScope>(
  "idempotency.commit-effects",
);

/**
 * The scope an effect requested here belongs to: a committed scope has handed
 * its effects on, so work still running in it answers to its parent.
 */
const currentScope = (): CommitEffectScope | undefined => {
  let scope = commitEffectScope.getStore();
  while (scope?.state === "committed") {
    scope = scope.parent;
  }
  return scope;
};

const enqueue = (effect: CommitEffect, afterRollbackToo: boolean): void => {
  const scope = currentScope();
  if (scope === undefined) {
    effect();
    return;
  }
  if (scope.state === "open") {
    scope.effects.push({ effect, afterRollbackToo });
    return;
  }
  // Rolled back: detached work outliving its transaction cannot revive the
  // write's effects, but work it starts itself still runs.
  if (afterRollbackToo) {
    effect();
  }
};

/**
 * Run `effect` once the writes the caller has made so far are committed.
 *
 * Every database transaction and savepoint opens a scope, and so does a
 * request receipt, so this holds wherever the call sits: inside a transaction
 * callback, in a helper handed the transaction from another module, or after
 * the handler's own transaction returned under a replayable request whose
 * receipt has not committed yet. With no open scope the writes are already
 * durable and the effect runs at once. A rollback drops it, and a replayed
 * request never reruns the handler, so it happens once.
 */
export const afterCommit = (effect: CommitEffect): void => {
  enqueue(effect, false);
};

/**
 * Start `work` once the caller's open transactions have ended, committed or
 * not, so it never runs beside writes it cannot see yet. `detached` starts
 * its work through this.
 */
export const afterTransactionsEnd = (work: CommitEffect): void => {
  enqueue(work, true);
};

/** Whether the caller runs before some write it can see has committed. */
export const hasUncommittedWrites = (): boolean =>
  currentScope()?.state === "open";

/**
 * Run released effects outside any scope, so one that requests another runs
 * it at once, and one that throws does not stop the rest. Effects must not
 * throw; once every effect has run, the first that did stops the caller.
 */
const runEffects = (effects: readonly QueuedEffect[]): void => {
  // `map` runs every effect before `find` looks for a failure.
  const failure = effects
    .map(({ effect }) => Result.try(() => commitEffectScope.exit(effect)))
    .find((ran) => ran.isErr());
  if (failure !== undefined) {
    panic("A commit effect threw; effects must not throw", failure.error);
  }
};

type OpenedCommitEffects = {
  /** Runs `work` inside the scope, so the effects it requests wait. */
  run: <T>(work: () => T) => T;
  /**
   * Settles the scope once its transaction has ended. Inside another open
   * scope, the effects owed are handed to it, since the outer write may still
   * roll back; an outermost scope runs them. A rolled-back scope keeps only
   * work that runs either way.
   */
  settle: (durable: boolean) => void;
};

/**
 * Open the commit-effect scope of one transaction. The caller enters it with
 * `run` wherever the transaction's callback executes, and settles it after
 * the transaction has committed or rolled back.
 *
 * `independent` marks a transaction on its own connection: once it commits,
 * its writes stay even if an enclosing scope rolls back, so its effects run
 * when that scope ends either way. A savepoint or a receipt is not.
 */
export const openTransactionCommitEffects = ({
  independent,
}: {
  independent: boolean;
}): OpenedCommitEffects => {
  const parent = currentScope();
  const scope: CommitEffectScope = { state: "open", effects: [], parent };
  return {
    run: (work) => commitEffectScope.run(scope, work),
    settle: (durable) => {
      if (scope.state !== "open") {
        return;
      }
      const effects = scope.effects.splice(0);
      scope.state = durable ? "committed" : "rolled-back";
      const owed = (
        durable ? effects : effects.filter((queued) => queued.afterRollbackToo)
      ).map((queued) => ({
        effect: queued.effect,
        afterRollbackToo: queued.afterRollbackToo || (independent && durable),
      }));
      let target = parent;
      while (target?.state === "committed") {
        target = target.parent;
      }
      if (target?.state === "open") {
        pushEach(target.effects, owed);
        return;
      }
      runEffects(
        target?.state === "rolled-back"
          ? owed.filter((queued) => queued.afterRollbackToo)
          : owed,
      );
    },
  };
};

/**
 * Run `transaction` with commit effects deferred, then release them only when
 * `committed` says the transaction's writes are durable.
 */
export const withDeferredCommitEffects = async <T>(
  transaction: () => Promise<T>,
  committed: (value: T) => boolean,
): Promise<T> => {
  const scope = openTransactionCommitEffects({ independent: false });
  let durable = false;
  try {
    const value = await scope.run(transaction);
    durable = committed(value);
    return value;
  } finally {
    // A throw or an uncommitted result drops the effects; detached work that
    // registers one later is dropped too.
    scope.settle(durable);
  }
};
