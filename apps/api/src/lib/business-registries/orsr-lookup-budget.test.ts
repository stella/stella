import { expect, test } from "bun:test";

import {
  createLocalOrsrRequestBudget,
  reserveOrsrRequest,
} from "./orsr-lookup-budget";

test("admits a physical request against a shared deployment slot", async () => {
  const calls: string[][] = [];
  const connect = async () => ({
    send: async (command: string, args: string[]) => {
      calls.push([command, ...args.slice(1, -1)]);
      return 1;
    },
  });
  expect(await reserveOrsrRequest({ local: false, connect })).toMatchObject({
    status: "ok",
  });
  expect(calls).toEqual([
    [
      "EVAL",
      "1",
      "api-ratelimit:{orsr-lookup}:requests",
      "100",
      "86400000",
      "5",
      "30000",
    ],
  ]);
});

const unavailable = {
  status: "error",
  error: { status: 503, code: "upstream_unavailable" },
} as const;

test("refuses the lookup when shared admission cannot be established", async () => {
  for (const reply of [0, null, "unexpected"]) {
    expect(
      await reserveOrsrRequest({
        local: false,
        connect: async () => ({ send: async () => reply }),
      }),
    ).toMatchObject(unavailable);
  }
});

test("fails closed when the shared counter cannot be reached or updated", async () => {
  const fail = async () => {
    throw new Error("unavailable");
  };
  for (const connect of [fail, async () => ({ send: fail })]) {
    expect(await reserveOrsrRequest({ local: false, connect })).toMatchObject(
      unavailable,
    );
  }
});

test("admits a desktop extract and manual reformat within the short window", async () => {
  let now = 0;
  const options = {
    local: true,
    testEnvironment: false,
    now: () => now,
    reserveLocal: createLocalOrsrRequestBudget(),
  };

  const admitFour = async () => {
    const attempts = await Promise.all(
      Array.from({ length: 4 }, async () => await reserveOrsrRequest(options)),
    );
    expect(attempts.map(({ status }) => status)).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
    ]);
  };

  await admitFour();
  now = 29_000;
  expect(await reserveOrsrRequest(options)).toMatchObject({ status: "ok" });
  expect(await reserveOrsrRequest(options)).toMatchObject(unavailable);

  // Four requests age out. The request delayed until 29 seconds still counts.
  now = 30_000;
  await admitFour();
  expect(await reserveOrsrRequest(options)).toMatchObject(unavailable);
});

test("enforces the rolling daily request window", async () => {
  let now = 86_400_000;
  const options = {
    local: true,
    testEnvironment: false,
    now: () => now,
    reserveLocal: createLocalOrsrRequestBudget(),
  };

  for (let window = 0; window < 20; window += 1) {
    const attempts = await Promise.all(
      Array.from({ length: 5 }, async () => await reserveOrsrRequest(options)),
    );
    expect(attempts.map(({ status }) => status)).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
    ]);
    now += 30_000;
  }
  expect(await reserveOrsrRequest(options)).toMatchObject(unavailable);

  now = 2 * 86_400_000;
  expect(await reserveOrsrRequest(options)).toMatchObject({ status: "ok" });
});
