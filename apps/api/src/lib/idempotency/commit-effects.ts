import { AsyncLocalStorage } from "node:async_hooks";

/**
 * A side effect owed only once a write is durable: a notification fan-out, a
 * search-repair nudge, a realtime broadcast, a job another process acts on. It
 * must not throw; asynchronous work inside it stays detached and captured.
 */
type CommitEffect = () => void;

type CommitEffectScope = {
  state: "open" | "committed" | "rolled-back";
  effects: CommitEffect[];
};

const commitEffectScope = new AsyncLocalStorage<CommitEffectScope>();

/**
 * Run `effect` once the writes the caller has made so far are committed.
 *
 * Every database transaction opens a scope (`openTransactionCommitEffects`),
 * and so does a request receipt, so this holds wherever the call sits: inside
 * a transaction callback, in a helper handed the transaction from another
 * module, or after the handler's own transaction returned under a replayable
 * request whose receipt has not committed yet. With no open scope the writes
 * are already durable and the effect runs at once. A rolled-back scope drops
 * it, and a replayed request never reruns the handler, so it happens once.
 */
export const afterCommit = (effect: CommitEffect): void => {
  const scope = commitEffectScope.getStore();
  if (scope === undefined || scope.state === "committed") {
    effect();
    return;
  }
  if (scope.state === "open") {
    scope.effects.push(effect);
  }
};

/** Whether the caller runs before some write it can see has committed. */
export const hasUncommittedWrites = (): boolean =>
  commitEffectScope.getStore()?.state === "open";

type OpenedCommitEffects = {
  /** Runs `work` inside the scope, so the effects it requests wait. */
  run: <T>(work: () => T) => T;
  /**
   * Settles the scope once its transaction has ended. A durable scope inside
   * another open scope hands its effects to that one, since the outer write
   * may still roll back; an outermost one releases them. A scope that is not
   * durable drops them, and so does detached work that registers one later.
   */
  settle: (durable: boolean) => void;
};

/**
 * Open the commit-effect scope of one transaction. The caller enters it with
 * `run` wherever the transaction's callback executes, and settles it after
 * the transaction has committed or rolled back.
 */
export const openTransactionCommitEffects = (): OpenedCommitEffects => {
  const parent = commitEffectScope.getStore();
  const scope: CommitEffectScope = { state: "open", effects: [] };
  return {
    run: (work) => commitEffectScope.run(scope, work),
    settle: (durable) => {
      if (scope.state !== "open") {
        return;
      }
      const effects = scope.effects.splice(0);
      scope.state = durable ? "committed" : "rolled-back";
      if (!durable) {
        return;
      }
      if (parent?.state === "open") {
        parent.effects.push(...effects);
        return;
      }
      for (const effect of effects) {
        effect();
      }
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
  const scope = openTransactionCommitEffects();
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
