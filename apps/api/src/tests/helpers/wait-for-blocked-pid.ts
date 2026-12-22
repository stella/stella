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

// Observe the server lock wait before releasing or terminating either session.
export const waitForBlockedPid = async (observer: SQL, pair: LockPair) => {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    // db-await-in-loop: bounded catalog barrier proves a lock wait before injecting cancellation.
    if (await isBlockedBy(observer, pair)) {
      return;
    }
  }
  panic(`Session ${pair.waitingPid} did not wait for ${pair.holdingPid}`);
};
