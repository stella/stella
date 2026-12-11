// The one place a database transaction opens its commit-effect scope.
//
// `createSqlClient` passes every Bun SQL client through `scopeTransactions`;
// lint (`sql-client-owner`) refuses a `SQL` client built anywhere else, and
// `transaction-entry.census.test.ts` refuses Bun's default client. So
// every transaction, on a pool, a reserved session, a dedicated maintenance
// connection or a script's client, and every savepoint inside one, defers
// the effects requested in it (`afterCommit`) until its COMMIT and drops them
// with its ROLLBACK, in whatever module the handle travels to. Sessions that
// issue their own transaction-control statements go through
// `runRawTransaction`, and savepoints issued as text through
// `withExecutorSavepoint`; `transaction-entry.census.test.ts` refuses such a
// statement anywhere else.

import { panic } from "better-result";
import { AsyncLocalStorage } from "node:async_hooks";

import { openTransactionCommitEffects } from "@/api/lib/idempotency/commit-effects";

type Callable = (...args: unknown[]) => unknown;

const isCallable = (value: unknown): value is Callable =>
  typeof value === "function";

/**
 * Runs the transaction `open` starts inside a commit-effect scope, and each
 * callback it hands to the driver in the async context of the caller: Bun
 * calls a `begin` callback when a connection frees up, in whatever context
 * that happens, so restoring the caller's keeps the scope (and the caller's
 * query count and request) with the work.
 */
const runInScope = async (
  independent: boolean,
  open: (enter: (callback: Callable) => Callable) => Promise<unknown>,
): Promise<unknown> => {
  const runInCaller = AsyncLocalStorage.snapshot();
  const effects = openTransactionCommitEffects({ independent });
  let durable = false;
  try {
    const result = await open(
      (callback) =>
        async (...args: unknown[]) =>
          await runInCaller(
            async () =>
              await effects.run(
                async () =>
                  await callback(
                    ...args.map((handle) =>
                      isCallable(handle) ? scopeSavepoints(handle) : handle,
                    ),
                  ),
              ),
          ),
    );
    durable = true;
    return result;
  } finally {
    effects.settle(durable);
  }
};

/** `method` with each callback argument entered into a fresh scope. */
const scoped =
  (method: Callable, target: object, independent: boolean) =>
  async (...args: unknown[]): Promise<unknown> =>
    await runInScope(
      independent,
      async (enter) =>
        await Reflect.apply(
          method,
          target,
          args.map((argument) =>
            isCallable(argument) ? enter(argument) : argument,
          ),
        ),
    );

const scopedHandles = new WeakSet<object>();

/**
 * A transaction or savepoint handle whose savepoints open their own scope:
 * their effects wait for the enclosing COMMIT and drop with their own
 * ROLLBACK. Handles are driver objects, so this wraps rather than mutates.
 */
const scopeSavepoints = <THandle extends Callable>(
  handle: THandle,
): THandle => {
  if (scopedHandles.has(handle)) {
    return handle;
  }
  const proxy = new Proxy(handle, {
    get: (target, property) => {
      const member: unknown = Reflect.get(target, property, target);
      if (!isCallable(member)) {
        return member;
      }
      const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
      if (
        descriptor?.configurable === false &&
        "writable" in descriptor &&
        !descriptor.writable
      ) {
        return member;
      }
      return property === "savepoint"
        ? scoped(member, target, false)
        : member.bind(target);
    },
  });
  scopedHandles.add(proxy);
  return proxy;
};

const refuseTwoPhase = (): never =>
  panic(
    "Two-phase transactions are not supported: their effects could not wait for COMMIT PREPARED; use begin",
  );

const scopedBegins = new WeakMap<object, unknown>();

/**
 * Make every transaction `client` opens, directly or on a session it
 * reserves, run in its own commit-effect scope. Idempotent; a client whose
 * `begin` was replaced since is scoped again.
 */
export const scopeTransactions = <TClient extends object>(
  client: TClient,
): TClient => {
  const begin: unknown = Reflect.get(client, "begin");
  if (!isCallable(begin) || scopedBegins.get(client) === begin) {
    return client;
  }
  const scopedBegin = scoped(begin, client, true);
  Object.defineProperty(client, "begin", {
    configurable: true,
    value: scopedBegin,
  });
  scopedBegins.set(client, scopedBegin);
  const transaction: unknown = Reflect.get(client, "transaction");
  if (isCallable(transaction)) {
    Object.defineProperty(client, "transaction", {
      configurable: true,
      value: scoped(transaction, client, true),
    });
  }
  const reserve: unknown = Reflect.get(client, "reserve");
  if (isCallable(reserve)) {
    Object.defineProperty(client, "reserve", {
      configurable: true,
      value: async (...args: unknown[]): Promise<unknown> => {
        const session: unknown = await Reflect.apply(reserve, client, args);
        return isCallable(session) ? scopeTransactions(session) : session;
      },
    });
  }
  for (const twoPhase of ["beginDistributed", "distributed"] as const) {
    if (isCallable(Reflect.get(client, twoPhase))) {
      Object.defineProperty(client, twoPhase, {
        configurable: true,
        value: refuseTwoPhase,
      });
    }
  }
  return client;
};
