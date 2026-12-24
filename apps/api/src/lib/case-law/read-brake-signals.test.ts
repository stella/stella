import { expect, spyOn, test } from "bun:test";

import { defaultConfig } from "@stll/db-load-gate/health";

import {
  readBrakeSignalSource,
  readBrakeSignalSourceOf,
  readIsManaged,
  unmeteredEbsSignalReader,
} from "@/api/lib/case-law/read-brake-signals";
import * as ebsSignalReader from "@/api/lib/db/ebs-signal-reader";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

test("only an unmanaged server on this machine counts as local", () => {
  for (const configuration of ["enabled", "disabled", "missing"] as const) {
    for (const hostname of ["localhost", "127.0.0.1", "db.example.test"]) {
      for (const isManaged of [true, false]) {
        const { type } = readBrakeSignalSourceOf({
          configuration,
          hostname,
          isManaged,
        });
        expect(type === "local").toBe(
          configuration !== "enabled" &&
            !isManaged &&
            hostname !== "db.example.test",
        );
        // A managed server is metered or held, whatever its address says and
        // whatever the settings switch off.
        if (isManaged) {
          expect(type).toBe(
            configuration === "enabled" ? "configured" : "unmetered",
          );
        }
      }
    }
  }
});

test("a managed server without metrics reads as unknown, never as normal", async () => {
  const read = unmeteredEbsSignalReader({
    clock: () => 1_000_000,
    config: defaultConfig,
  });
  expect(await read()).toMatchObject({
    indicator: "ebs_balance",
    kind: "unknown",
  });
});

/** Asks a server whose answer to the role question is `answer`. */
const askServer = async (answer: () => Promise<unknown>) =>
  await readIsManaged(async (work) => {
    let statements = 0;
    return await work(
      transactionDouble({
        execute: async () => {
          statements += 1;
          // The first statement sets the question's own timeout.
          return statements === 1 ? [] : await answer();
        },
      }),
    );
  }, 50);

test("only a server that says so is unmanaged; a failed question holds", async () => {
  expect(await askServer(async () => [{ managed: false }])).toBe(false);
  for (const [name, answer] of [
    ["managed", async () => [{ managed: true }]],
    ["no row", async () => []],
    ["no value", async () => [{ managed: null }]],
    [
      "error",
      async () => await Promise.reject(new TypeError("connection lost")),
    ],
    ["silence", async () => await Promise.withResolvers<never>().promise],
  ] as const) {
    const isManaged = await askServer(answer);
    expect({ name, isManaged }).toEqual({ name, isManaged: true });
    expect(
      readBrakeSignalSourceOf({
        configuration: "disabled",
        hostname: "localhost",
        isManaged,
      }),
    ).toEqual({ type: "unmetered" });
  }
});

test("a metered database is not asked what it is; any other one is", async () => {
  let asked = 0;
  const managedServer = async <T>(
    work: (tx: ReturnType<typeof transactionDouble>) => Promise<T>,
  ): Promise<T> => {
    asked += 1;
    return await work(
      transactionDouble({ execute: async () => [{ managed: true }] }),
    );
  };
  const configuration = spyOn(ebsSignalReader, "resolveEbsConfiguration");
  try {
    configuration.mockReturnValue({
      type: "enabled",
      instanceIdentifier: "fixture",
    });
    expect(await readBrakeSignalSource(managedServer)).toEqual({
      type: "configured",
    });
    expect(asked).toBe(0);
    for (const type of ["disabled", "missing"] as const) {
      configuration.mockReturnValue({ type });
      expect(await readBrakeSignalSource(managedServer)).toEqual({
        type: "unmetered",
      });
    }
    expect(asked).toBe(2);
  } finally {
    configuration.mockRestore();
  }
});
