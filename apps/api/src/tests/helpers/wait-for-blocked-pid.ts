import { panic } from "better-result";
import type { SQL } from "bun";

type LockPair = { waitingPid: number; holdingPid: number };

export const isBlockedBy = async (
  observer: SQL,
  { waitingPid, holdingPid }: LockPair,
) => {
  const rows = await observer<
    { waiting: boolean }[]
  >`select ${holdingPid} = any(pg_blocking_pids(${waitingPid})) as waiting`;
  return rows.at(0)?.waiting === true;
};

/** Whether any session of this database waits on a lock `holdingPid` holds. */
export const isBlockingAny = async (observer: SQL, holdingPid: number) => {
  const rows = await observer<{ blocking: boolean }[]>`select exists (
      select 1 from pg_stat_activity
      where datname = current_database()
        and ${holdingPid}::int = any(pg_blocking_pids(pid))
    ) as blocking`;
  return rows.at(0)?.blocking === true;
};

/** Whether some session came to wait on a lock `holdingPid` holds, within 3 s. */
export const waitUntilBlockingAny = async (
  observer: SQL,
  holdingPid: number,
) => {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    // db-await-in-loop: bounded catalog barrier proves a lock wait before the holder commits.
    if (await isBlockingAny(observer, holdingPid)) {
      return true;
    }
  }
  return false;
};

type WaitForBlockedPidOptions = {
  /** Ends the polling without a verdict, for a caller that races it. */
  signal?: AbortSignal;
};

// Observe the server lock wait before releasing or terminating either session.
export const waitForBlockedPid = async (
  observer: SQL,
  pair: LockPair,
  { signal }: WaitForBlockedPidOptions = {},
) => {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    if (signal?.aborted === true) {
      return;
    }
    // db-await-in-loop: bounded catalog barrier proves a lock wait before injecting cancellation.
    if (await isBlockedBy(observer, pair)) {
      return;
    }
  }
  panic(`Session ${pair.waitingPid} did not wait for ${pair.holdingPid}`);
};
