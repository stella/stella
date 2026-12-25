import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { panicOnUnlistedEnvironmentWrite } from "@/api/tests/env-write-guard";

import { followDelayedJob } from "./delayed-job";
import { followPhoneDelivery } from "./phone-delivery";

const INCOMPLETE = "await each step of the scenario to its end";
const TOKEN = "a1";
const lookAround = async () => await Promise.resolve();

type PhoneScenario = Parameters<typeof followPhoneDelivery>[0]["scenario"];
const phone = async (scenario: PhoneScenario) =>
  await followPhoneDelivery({
    queue: "push-notifications",
    databaseUrl: "",
    scenario,
    startWorker: (_, openTransport) => {
      const sent = openTransport().post({
        origin: "https://phones.example.test",
        path: `/3/device/${TOKEN}`,
        headers: {},
        body: "{}",
      });
      return {
        queues: ["push-notifications"],
        close: async () => {
          await sent;
        },
      };
    },
  });

type DelayedScenario = Parameters<typeof followDelayedJob>[0]["scenario"];
const delayed = async (scenario: DelayedScenario) =>
  await followDelayedJob({
    queue: "style-set-package-cleanup",
    databaseUrl: "",
    delayMs: 60_000,
    scenario,
    startWorker: () => ({
      queues: ["style-set-package-cleanup"],
      close: lookAround,
    }),
  });

test("a scenario that ends each step passes", async () => {
  await phone(async (sentTo) => {
    expect((await sentTo(TOKEN)).body).toBe("{}");
  });
  const looked: string[] = [];
  await delayed(async (workerAt) => {
    await workerAt("before", async () => {
      looked.push(await Promise.resolve("before"));
    });
    await workerAt("after", async () => {
      looked.push(await Promise.resolve("after"));
    });
  });
  expect(looked).toEqual(["before", "after"]);
});

const isIncomplete = async (scenario: Promise<void>) =>
  expect(String(await rejectionOf(scenario))).toContain(INCOMPLETE);

test("a delivery nobody waited for fails", async () => {
  await isIncomplete(phone(lookAround));
  await isIncomplete(
    phone(async (sentTo) => {
      await Promise.resolve(async () => await sentTo(TOKEN));
    }),
  );
});

test("a wait looked at from one side only fails", async () => {
  for (const moment of ["before", "after"] as const) {
    await isIncomplete(
      delayed(async (workerAt) => {
        await workerAt(moment, lookAround);
      }),
    );
  }
});

test("a look still under way or given up fails", async () => {
  const later = Promise.withResolvers<undefined>();
  const looks: Promise<void>[] = [];
  await isIncomplete(
    delayed(async (workerAt) => {
      await workerAt("before", lookAround);
      await workerAt("after", lookAround);
      looks.push(
        workerAt("after", async () => {
          await later.promise;
        }),
      );
    }),
  );
  later.resolve(undefined);
  await Promise.all(looks);
  await isIncomplete(
    delayed(async (workerAt) => {
      await workerAt("before", lookAround);
      await rejectionOf(
        workerAt("after", async () => {
          await Promise.reject(new TypeError("not yet"));
        }),
      );
    }),
  );
});

test("a test file cannot turn its own gate off", () => {
  const gate = "STELLA_RUN_POSTGRES_TESTS";
  expect(() => panicOnUnlistedEnvironmentWrite(gate)).toThrow(
    `${gate} is written to process.env during a test`,
  );
});
