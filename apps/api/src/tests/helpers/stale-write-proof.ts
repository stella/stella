import { panic } from "better-result";
import { describe, test } from "bun:test";
import { notDeepStrictEqual, ok, strictEqual } from "node:assert";

import { unwrapStatus } from "@/api/http/status";
import type { WriteContract } from "@/api/lib/write-contract/write-contract";
import {
  type ConflictCode,
  refusesStaleWrite,
  storesOneOfTwo,
} from "@/api/tests/helpers/stale-write";

type Answer = Parameters<typeof unwrapStatus>[0];

type StaleWriteScenario<Reading> = {
  conflict?: ConflictCode;
  /** Everything the replacement could overwrite. */
  read: () => Promise<unknown>;
  /** How many writes the record has kept: its versions, or its audit events. */
  countWrites: () => Promise<number>;
  /** The token a person opening the record now would hold. */
  open: () => Promise<Reading>;
  /** A person's save: a value of their own, from the reading they opened. */
  write: (value: string, reading: Reading) => Promise<Answer>;
};

const lands = async (
  {
    read,
    write,
  }: Pick<StaleWriteScenario<never>, "read"> & {
    write: () => Promise<Answer>;
  },
  message: string,
) => {
  const before = await read();
  const answer = unwrapStatus(await write());
  strictEqual(answer.code, undefined, `${message}: ${JSON.stringify(answer)}`);
  notDeepStrictEqual(await read(), before, message);
};

/**
 * Two people open one record and both save. The later save is refused and
 * leaves the first alone, and lands once it is made from the newer reading: a
 * route that refuses every write proves nothing. Of two saves sent at once,
 * one is stored.
 */
const verifyStaleWrite = async <Reading>({
  read,
  conflict,
  countWrites,
  open,
  write,
}: StaleWriteScenario<Reading>) => {
  const opened = await open();
  await lands(
    { read, write: async () => await write("first save", opened) },
    "the first save must be stored",
  );
  await refusesStaleWrite({
    conflict,
    read,
    write: async () => await write("stale save", opened),
  });
  const reopened = await open();
  await lands(
    { read, write: async () => await write("fresh save", reopened) },
    "a save from the newer reading must be stored",
  );
  const shared = await open();
  const count = await countWrites();
  await storesOneOfTwo(
    [write("one of two", shared), write("two of two", shared)],
    conflict,
  );
  strictEqual(await countWrites(), count + 1, "one of two saves must be kept");
};

/**
 * Registers the stale-write proof of one replacement route.
 * `check-write-contracts` accepts it where the comparison sits too deep in the
 * write path to be traced from the handler's source. The gate is spelled out
 * in the test file because the Postgres runner selects files by its text.
 */
export const testRefusesStaleWrite = (
  subject: { config: WriteContract },
  title: string,
  run: (
    verify: <Reading>(scenario: StaleWriteScenario<Reading>) => Promise<void>,
    databaseUrl: string,
  ) => Promise<void>,
  gate: "STELLA_RUN_POSTGRES_TESTS",
) => {
  describe.skipIf(process.env[gate] !== "true")("stale write", () => {
    test(title, async () => {
      ok(
        subject.config.contract === "replace" &&
          subject.config.precondition.type !== "deferred",
        "the route must declare the precondition this test proves",
      );
      let isVerified = false;
      await run(
        async (scenario) => {
          await verifyStaleWrite(scenario);
          isVerified = true;
        },
        process.env["DATABASE_URL"] ??
          panic("Postgres test requires DATABASE_URL"),
      );
      ok(isVerified, "the scenario was never verified");
    });
  });
};
