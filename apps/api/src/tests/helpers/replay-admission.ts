/**
 * Two replay workers that contend for one source's rows.
 *
 * The store ends a lock wait after its own limit, so on a busy server the
 * second worker may be refused instead of served. The scheduled tick ends on
 * that refusal and the next tick comes again. These helpers take that step
 * through the tick itself, so a test states what both workers hold in the end.
 */
import { panic, Result } from "better-result";
import type { SQL } from "bun";

import type { Verdict } from "@stll/db-load-gate/health";

import {
  type BackgroundReplayPreview,
  type BackgroundReplaySource,
  runBackgroundReplayTick,
} from "@/api/handlers/case-law/ingestion/background-replay";
import type { createBackgroundReplayStore } from "@/api/handlers/case-law/ingestion/background-replay-store";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

type ReplayWorker = {
  store: ReturnType<typeof createBackgroundReplayStore>;
  source: BackgroundReplaySource;
  /** The clock the worker's store was made with. */
  now: () => number;
};

const verdict = () => ({ kind: "normal", signals: [] }) satisfies Verdict;

/** One worker's tick runs alone here, so its lease, lane and slot are free. */
const noRelease = async () => await Promise.resolve();

/**
 * What the worker's next scheduled tick admits; it stops before pickup. A dry
 * run spends its attempt on admission, so the stopped tick returns it and the
 * receipt records that.
 */
const admitOnNextTick = async ({
  store,
  source,
  now,
}: ReplayWorker): Promise<BackgroundReplayPreview> => {
  const admitted: BackgroundReplayPreview[] = [];
  const admit = <T extends BackgroundReplayPreview>(admission: T): T => {
    admitted.push(admission);
    return admission;
  };
  await runBackgroundReplayTick({
    maxRows: 1,
    maxDurationMs: 60_000,
    dependencies: {
      ...store,
      chooseSource: async () => source,
      killRequested: async () => admitted.length > 0,
      acquireLease: async () => noRelease,
      acquireBatchLane: async () => noRelease,
      acquireHeavySlot: async () => noRelease,
      assertBatchOwnership: noRelease,
      gate: async () => verdict(),
      pendingBatch: async (from, utcDay) => {
        const pending = await store.pendingBatch(from, utcDay);
        return pending.type === "empty" ? pending : admit(pending);
      },
      reserveBatch: async (from, utcDay) =>
        admit(await store.reserveBatch(from, utcDay, verdict())),
      previewBatch: async (from, after) =>
        admit(await store.previewBatch(from, after)),
      replay: () => panic("The tick stops before it replays a row"),
      completeBatch: () => panic("The tick stops before it completes a row"),
      trackReport: () => undefined,
      metric: () => undefined,
      now,
      sleep: () => panic("The tick stops before it paces"),
    },
  });
  return admitted.at(0) ?? panic("The next replay tick admitted nothing");
};

/** Starts a worker's admission; its failure is held until it is settled. */
export const startReplayAdmission = (worker: ReplayWorker) => {
  const { store, source, now } = worker;
  const utcDay = new Date(now()).toISOString().slice(0, 10);
  const outcome = Result.tryPromise({
    try: async (): Promise<BackgroundReplayPreview> =>
      source.mode === "dry-run"
        ? await store.previewBatch(source, null)
        : await store.reserveBatch(source, utcDay, verdict()),
    catch: (cause) => cause,
  });
  return { worker, outcome };
};

type StartedReplayAdmission = ReturnType<typeof startReplayAdmission>;

const isLockLimit = (cause: unknown) =>
  isPgError(cause, PG_ERROR.LOCK_NOT_AVAILABLE);

/**
 * Resolves when the admission ran into the store's lock limit, which proves
 * that it waited even if no session saw it wait; any other end panics.
 */
export const outwaitedLockLimit = async ({
  outcome,
}: StartedReplayAdmission) => {
  const ended = await outcome;
  if (ended.isOk() || !isLockLimit(ended.error)) {
    panic("The admission ended without waiting for the lock");
  }
};

/**
 * What both workers hold once both admissions ended. Only a lock wait that ran
 * into the store's limit goes on to the next tick; any other failure is thrown.
 */
export const settleReplayAdmissions = async (
  first: StartedReplayAdmission,
  second: StartedReplayAdmission,
) => {
  const outcomes = {
    first: await first.outcome,
    second: await second.outcome,
  };
  const settle = async (
    { worker }: StartedReplayAdmission,
    outcome: Awaited<StartedReplayAdmission["outcome"]>,
  ) => {
    if (outcome.isOk()) {
      return outcome.value;
    }
    if (!isLockLimit(outcome.error)) {
      throw outcome.error;
    }
    return await admitOnNextTick(worker);
  };
  return [
    await settle(first, outcomes.first),
    await settle(second, outcomes.second),
  ] as const;
};

type SeeReplayAdmissionWaitOptions = {
  observer: SQL;
  waitingPid: number;
  holdingPid: number;
};

/**
 * Resolves once the server shows the admission waiting for the holder, or the
 * store's limit ended that wait first. The observer is idle again by then.
 */
export const seeReplayAdmissionWait = async (
  admission: StartedReplayAdmission,
  { observer, waitingPid, holdingPid }: SeeReplayAdmissionWaitOptions,
) => {
  const polling = new AbortController();
  const seen = waitForBlockedPid(
    observer,
    { waitingPid, holdingPid },
    { signal: polling.signal },
  );
  try {
    await Promise.race([seen, outwaitedLockLimit(admission)]);
  } finally {
    polling.abort();
    await Promise.allSettled([seen]);
  }
};

/** Two workers admit at once. */
export const admitReplayWorkers = async (
  first: ReplayWorker,
  second: ReplayWorker,
) =>
  await settleReplayAdmissions(
    startReplayAdmission(first),
    startReplayAdmission(second),
  );
