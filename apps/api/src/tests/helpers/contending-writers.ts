import { panic } from "better-result";
import { strictEqual } from "node:assert";

import { runInProcessScope } from "@/api/lib/async-context/context-stores";
import {
  type GatedTestClientScope,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

export type WriterRace = {
  block: (compete: () => Promise<unknown>) => Promise<void>;
  pending: readonly Promise<unknown>[];
};

const prepareWriters = async ({ openClient }: GatedTestClientScope) => {
  const holder = openClient({ max: 1 });
  const waiter = openClient({ max: 1 });
  const observer = openClient();
  const pid = async (client: typeof holder) =>
    (await client.sql<{ pid: number }[]>`select pg_backend_pid() as pid`).at(0)
      ?.pid ?? panic("Missing writer backend");
  const holdingPid = await pid(holder);
  const waitingPid = await pid(waiter);
  let completed = 0;
  const race = async (run: (race: WriterRace) => Promise<void>) => {
    const pending: Promise<unknown>[] = [];
    let drained: Promise<unknown> | undefined;
    let observed = false;
    const block = async (compete: () => Promise<unknown>) => {
      strictEqual(pending.length, 0, "Only one competing write is expected");
      // Another request, though it starts within the holder's transaction:
      // it carries none of the holder's request state.
      pending.push(runInProcessScope(compete));
      // Observe rejection immediately, but drain only after the holder commits
      // or rolls back. Awaiting the blocked request here would deadlock.
      drained = Promise.allSettled(pending);
      await waitForBlockedPid(observer.sql, { holdingPid, waitingPid });
      observed = true;
    };
    try {
      await run({ block, pending });
      strictEqual(
        observed,
        true,
        "Expected a PostgreSQL lock wait between the writers",
      );
      const [response] = await Promise.all(pending);
      completed++;
      return response;
    } finally {
      await drained;
    }
  };
  return {
    writers: { holder, waiter, observer, race },
    assertCompleted: () =>
      strictEqual(completed > 0, true, "No contention scenario completed"),
  };
};

export type ContendingWriters = Awaited<
  ReturnType<typeof prepareWriters>
>["writers"];

export const withContendingWriters = async (
  databaseUrl: string,
  run: (writers: ContendingWriters) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async (clients) => {
    const { writers, assertCompleted } = await prepareWriters(clients);
    await run(writers);
    assertCompleted();
  });
