import { panic, Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";

import { withTimeout } from "@stll/concurrency/with-timeout";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { type Clock, systemClock } from "@stll/test-kit";

import { setSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { isBlockedBy } from "@/api/tests/helpers/wait-for-blocked-pid";

type Actor = "a" | "b";
export type InterleavingToken = `${Actor}.${string}`;
type Step = {
  name: string;
  /** Application waits must consume the signal and settle after cancellation. */
  run: (tx: Transaction, signal: AbortSignal) => Promise<unknown>;
};
type Participant = {
  steps: readonly Step[];
  transaction?: <T>(run: (tx: Transaction) => Promise<T>) => Promise<T>;
};
type TransactionOutcome =
  | { status: "committed" }
  | {
      status: "serialization-error" | "deadlock" | "app-error";
      error: unknown;
    };
export type InterleavingResult<State> = {
  schedule: readonly InterleavingToken[];
  executed: InterleavingToken[];
  blocked: InterleavingToken[];
  sessions: Record<Actor, { pid: number; xid: string }>;
  outcomes: Record<Actor, TransactionOutcome>;
  state: State;
};
export class InterleavingTimeout extends TaggedError("InterleavingTimeout")<{
  message: string;
  /** Released steps that had not finished, in release order. */
  stuck: readonly InterleavingToken[];
}> {}

const CANCELLATION_TIMEOUT_MS = 2000;

/** A schedule's token, taken apart once; nothing reads an actor off its text again. */
type ScheduledStep = {
  readonly actor: Actor;
  readonly step: string;
  readonly token: InterleavingToken;
};

/** One actor and one non-empty step name on a single line. */
const SCHEDULE_TOKEN = /^(?<actor>[ab])\.(?<step>.+)$/u;

const parseToken = (token: InterleavingToken): ScheduledStep => {
  const parts = SCHEDULE_TOKEN.exec(token)?.groups;
  const actor = parts?.["actor"];
  const step = parts?.["step"];
  if ((actor !== "a" && actor !== "b") || step === undefined) {
    return panic(
      'Every schedule token must be "a.<step>" or "b.<step>" on one line',
    );
  }
  return { actor, step, token };
};

type ProgressWatchdogOptions = {
  /** How long the watched work may go without progress. */
  windowMs: number;
  clock: Clock;
  /** Called once, when a window passes without progress: the failure to raise. */
  onStall: () => Error;
};

/**
 * Fails work that has stopped, never work that is merely slow: each call to
 * `progress` opens a new window, so a loaded machine may take any number of
 * them, and only a whole window without progress is a stall.
 */
export const createProgressWatchdog = ({
  windowMs,
  clock,
  onStall,
}: ProgressWatchdogOptions) => {
  const stall = Promise.withResolvers<never>();
  // swallow-ok: a stall may come while nobody waits; the next `bounded` raises it.
  stall.promise.catch(() => undefined);
  const stopping = new AbortController();
  const state = { lastProgressMs: clock.monotonic() };
  const watch = async () => {
    while (!stopping.signal.aborted) {
      const quietMs = clock.monotonic() - state.lastProgressMs;
      if (quietMs >= windowMs) {
        stall.reject(onStall());
        return;
      }
      // Sleeps to the end of the window the latest progress opened; progress
      // made meanwhile is seen on waking.
      await clock.sleep(windowMs - quietMs, { signal: stopping.signal });
    }
  };
  const watching = Result.tryPromise(watch).then((watched) => {
    if (watched.isErr() && !stopping.signal.aborted) {
      stall.reject(watched.error.cause);
    }
    return undefined;
  });
  return {
    progress: () => {
      state.lastProgressMs = clock.monotonic();
    },
    /**
     * `work`, or the stall if that comes first. After a stall it always
     * raises: work that settled because of the stall is no result.
     */
    bounded: async <T>(work: PromiseLike<T>): Promise<T> =>
      await Promise.race([stall.promise, work]),
    /** Ends the watch; no stall comes after this is called. */
    stop: async () => {
      stopping.abort();
      await watching;
    },
  };
};

type ProgressWatchdog = ReturnType<typeof createProgressWatchdog>;

type InterleavingOptions<State> = {
  databaseUrl: string;
  a: Participant;
  b: Participant;
  schedules?: readonly (readonly InterleavingToken[])[];
  reset: () => Promise<void>;
  readState: () => Promise<State>;
  invariant: (result: InterleavingResult<State>) => void | Promise<void>;
  /**
   * How long a schedule may go without progress: a transaction opening, a
   * step or transaction finishing, or a step first seen waiting on a lock.
   * Never a budget for the whole schedule.
   */
  timeoutMs?: number;
  clock?: Clock;
};

/** Commit is a scheduled boundary: locks remain held after the last query. */
export const enumerateInterleavings = (
  a: readonly string[],
  b: readonly string[],
): InterleavingToken[][] => {
  const schedules: InterleavingToken[][] = [];
  const visit = (ai: number, bi: number, prefix: InterleavingToken[]) => {
    if (ai === a.length && bi === b.length) {
      schedules.push(prefix);
      return;
    }
    const left = a.at(ai);
    const right = b.at(bi);
    if (left !== undefined) {
      visit(ai + 1, bi, [...prefix, `a.${left}`]);
    }
    if (right !== undefined) {
      visit(ai, bi + 1, [...prefix, `b.${right}`]);
    }
  };
  visit(0, 0, []);
  return schedules;
};

const stepNames = ({ steps }: Participant) => {
  const names = steps.map(({ name }) => name);
  if (
    names.some((name) => !SCHEDULE_TOKEN.test(`a.${name}`)) ||
    names.includes("commit") ||
    new Set(names).size !== names.length
  ) {
    panic(
      "Interleaving steps need unique names on one line; commit is reserved",
    );
  }
  return [...names, "commit"];
};

/** Runs real transactions without retries, yielding only at declared boundaries. */
export const withInterleaving = async <State>({
  databaseUrl,
  a,
  b,
  schedules,
  reset,
  readState,
  invariant,
  timeoutMs = 5000,
  clock = systemClock,
}: InterleavingOptions<State>): Promise<InterleavingResult<State>[]> => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    panic("Interleaving requires a positive finite progress window");
  }
  const names = { a: stepNames(a), b: stepNames(b) };
  const selected = schedules ?? enumerateInterleavings(names.a, names.b);
  if (selected.length === 0) {
    panic("Interleaving requires at least one schedule");
  }
  const parsed = selected.map((schedule) => {
    if (schedule.length !== names.a.length + names.b.length) {
      panic("Schedule contains unexpected steps");
    }
    const steps = schedule.map(parseToken);
    for (const actor of ["a", "b"] as const) {
      const actual = steps.filter((step) => step.actor === actor);
      const expected = names[actor];
      if (
        actual.length !== expected.length ||
        actual.some(({ step }, index) => step !== expected.at(index))
      ) {
        panic(
          "Schedule must contain every step and commit in participant order",
        );
      }
    }
    return { schedule, steps };
  });
  const results: InterleavingResult<State>[] = [];
  for (const { schedule, steps } of parsed) {
    await reset();
    const result = await withGatedTestClients(
      databaseUrl,
      async ({ openClient }) => {
        const observer = openClient();
        const connections = { a: openClient(), b: openClient() };
        const ready = {
          a: Promise.withResolvers<{ pid: number; xid: string }>(),
          b: Promise.withResolvers<{ pid: number; xid: string }>(),
        };
        const gates = new Map<
          InterleavingToken,
          ReturnType<typeof Promise.withResolvers<undefined>>
        >();
        const opened = new Set<Actor>();
        const completed = new Set<InterleavingToken>();
        const executed: ScheduledStep[] = [];
        const blocked: InterleavingToken[] = [];
        const outcomes = new Map<Actor, TransactionOutcome>();
        const controller = new AbortController();
        const unfinished = () =>
          executed
            .filter(
              ({ actor, token }) =>
                !completed.has(token) && !outcomes.has(actor),
            )
            .map(({ token }) => token);
        /** What the schedule waits for right now, for the failure to name. */
        const waitingFor = (): string => {
          const opening = (["a", "b"] as const).filter(
            (actor) => !opened.has(actor),
          );
          if (opening.length > 0) {
            return `the transaction of ${opening.join(" and ")} to open`;
          }
          const tokens = unfinished();
          return tokens.length === 0
            ? "the final state to be read"
            : tokens
                .map((token) =>
                  blocked.includes(token)
                    ? `${token}, which waits on a lock`
                    : `${token} to finish`,
                )
                .join(" and ");
        };
        // Started inside the `try` below, whose `finally` stops it first.
        let watchdog: ProgressWatchdog | undefined;
        const stoppedEarly = () =>
          new InterleavingTimeout({
            message: "Interleaving stopped before its schedule finished",
            stuck: unfinished(),
          });
        // Settles whenever a step or a transaction finishes; the scheduler
        // awaits it instead of polling `completed`.
        let finished = Promise.withResolvers<undefined>();
        const complete = (token: InterleavingToken) => {
          completed.add(token);
          watchdog?.progress();
          finished.resolve(undefined);
          finished = Promise.withResolvers<undefined>();
        };
        // Backends running a caller step: the only statements cancellation targets.
        const stepPids = new Set<number>();
        const stepTasks: Promise<unknown>[] = [];
        const run = { over: false };
        // A cancel that reaches a backend while it runs COMMIT or ROLLBACK
        // aborts that statement and leaves the caller's connection in a failed
        // transaction block. Cancels therefore target only running steps, and
        // once aborted, actors end their transactions only after every cancel
        // has been sent; an idle backend then discards the cancel.
        const cancellationSent = Promise.withResolvers<undefined>();
        const afterCancellation = async () => {
          if (controller.signal.aborted) {
            await cancellationSent.promise;
          }
        };
        for (const token of schedule) {
          gates.set(token, Promise.withResolvers<undefined>());
        }
        const tasks: Promise<void>[] = [];
        const runActor = async (actor: Actor) => {
          const participant = actor === "a" ? a : b;
          const transaction =
            participant.transaction ??
            connections[actor].db.transaction.bind(connections[actor].db);
          const outcome = await Result.tryPromise(
            async () =>
              await transaction(async (tx) => {
                // A statement may wait on a lock while the other transaction
                // goes on, for one window per progress a schedule can make:
                // a lock wait and a finish for each of its tokens. Only a
                // backstop; the watchdog cancels a stuck statement first.
                await setSharedStatementTimeout(
                  tx,
                  timeoutMs * 2 * schedule.length,
                );
                const identity = await tx
                  .select({
                    pid: sql<number>`pg_backend_pid()`,
                    xid: sql<string>`txid_current()::text`,
                  })
                  .from(sql`(SELECT 1) AS identity`);
                const session =
                  identity.at(0) ?? panic("Transaction identity missing");
                opened.add(actor);
                watchdog?.progress();
                ready[actor].resolve(session);
                for (const step of participant.steps) {
                  const token: InterleavingToken = `${actor}.${step.name}`;
                  await (gates.get(token) ?? panic("Step gate missing"))
                    .promise;
                  await afterCancellation();
                  if (run.over) {
                    throw stoppedEarly();
                  }
                  stepPids.add(session.pid);
                  try {
                    const stepTask = step.run(tx, controller.signal);
                    stepTasks.push(stepTask);
                    await stepTask;
                  } finally {
                    await afterCancellation();
                    stepPids.delete(session.pid);
                  }
                  complete(token);
                }
                await (
                  gates.get(`${actor}.commit`) ?? panic("Commit gate missing")
                ).promise;
                await afterCancellation();
                if (run.over) {
                  throw stoppedEarly();
                }
              }),
          );
          if (outcome.isOk()) {
            outcomes.set(actor, { status: "committed" });
          } else {
            const errorCode = getPgErrorCode(outcome.error);
            if (errorCode === PG_ERROR.DEADLOCK_DETECTED) {
              outcomes.set(actor, { status: "deadlock", error: outcome.error });
            } else if (errorCode === PG_ERROR.SERIALIZATION_FAILURE) {
              outcomes.set(actor, {
                status: "serialization-error",
                error: outcome.error,
              });
            } else {
              outcomes.set(actor, {
                status: "app-error",
                error: outcome.error,
              });
            }
            ready[actor].reject(outcome.error);
          }
          complete(`${actor}.commit`);
        };
        try {
          const watching = createProgressWatchdog({
            windowMs: timeoutMs,
            clock,
            onStall: () => {
              const error = new InterleavingTimeout({
                message: `Interleaving made no progress for ${String(timeoutMs)} ms, waiting for ${waitingFor()}; schedule ${schedule.join(", ")}`,
                stuck: unfinished(),
              });
              controller.abort(error);
              return error;
            },
          });
          watchdog = watching;
          const { bounded } = watching;
          tasks.push(runActor("a"), runActor("b"));
          // Both identities are read inside BEGIN before any caller step is released.
          const identities = await bounded(
            Promise.all([ready.a.promise, ready.b.promise]),
          );
          const sessions = { a: identities[0], b: identities[1] };
          const remaining = [...steps];
          const pending = new Map<Actor, InterleavingToken>();
          while (remaining.length > 0 || pending.size > 0) {
            for (const [actor, token] of pending) {
              if (completed.has(token) || outcomes.get(actor)) {
                pending.delete(actor);
              }
            }
            if (remaining.length === 0 && pending.size === 0) {
              break;
            }
            const next = remaining.findIndex(
              ({ actor }) => !pending.has(actor),
            );
            if (next === -1) {
              // Both actors run a step: wait for one to finish.
              await bounded(finished.promise);
              continue;
            }
            const released =
              remaining.splice(next, 1).at(0) ??
              panic("Schedule token missing");
            const { actor, token } = released;
            if (outcomes.get(actor)) {
              continue;
            }
            executed.push(released);
            (gates.get(token) ?? panic("Step gate missing")).resolve(undefined);
            pending.set(actor, token);
            // The step either finishes here or waits on the other session's
            // lock, which only the server's lock graph shows.
            const reached = await bounded(
              waitForExternalState({
                description: `step ${token} finishes or waits on a lock`,
                intervalMs: 5,
                // No budget of its own: the watchdog bounds the whole wait,
                // its pauses included, so a step that ends because of a stall
                // never reads as finished.
                timeoutMs: Number.POSITIVE_INFINITY,
                read: async () => {
                  // Once the schedule is over nobody reads this wait's answer.
                  if (run.over || completed.has(token) || outcomes.get(actor)) {
                    return "finished" as const;
                  }
                  const blockedByPeer = await isBlockedBy(observer.sql, {
                    waitingPid: sessions[actor].pid,
                    holdingPid: sessions[actor === "a" ? "b" : "a"].pid,
                  });
                  return blockedByPeer && ("blocked" as const);
                },
              }),
            );
            if (reached === "blocked") {
              // Once per step: a wait that goes on is not progress.
              blocked.push(token);
              watching.progress();
            }
          }
          await bounded(Promise.all(tasks));
          const first =
            outcomes.get("a") ?? panic("First transaction outcome missing");
          const second =
            outcomes.get("b") ?? panic("Second transaction outcome missing");
          return {
            schedule,
            executed: executed.map(({ token }) => token),
            blocked,
            sessions,
            outcomes: { a: first, b: second },
            state: await bounded(readState()),
          };
        } finally {
          run.over = true;
          // First: the cleanup below is not the schedule's progress to watch.
          await watchdog?.stop();
          if (!outcomes.get("a") || !outcomes.get("b")) {
            controller.abort(stoppedEarly());
          }
          for (const gate of gates.values()) {
            gate.resolve(undefined);
          }
          await withTimeout(
            async () => {
              try {
                for (const pid of stepPids) {
                  await observer.sql`SELECT pg_cancel_backend(${pid})`;
                }
              } finally {
                cancellationSent.resolve(undefined);
              }
              // The schedule is over; cleanup has its own budget.
              await Promise.allSettled([...stepTasks, ...tasks]);
            },
            {
              label: "Interleaving cancellation",
              timeoutMs: CANCELLATION_TIMEOUT_MS,
            },
          );
        }
      },
      { closeMode: "force" },
    );
    results.push(result);
    await invariant(result);
  }
  return results;
};
