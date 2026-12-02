import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { reserveOrsrRequest } from "./orsr-lookup-budget";

test("admits a physical request against a shared deployment slot", async () => {
  const calls: string[][] = [];
  const connect = async () => ({
    send: async (command: string, args: string[]) => {
      calls.push([command, ...args.slice(1, -1)]);
      return 1;
    },
  });
  await reserveOrsrRequest({ local: false, connect });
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

test("refuses the lookup when shared admission cannot be established", async () => {
  for (const reply of [0, null, "unexpected"]) {
    expect(
      await rejectionOf(
        reserveOrsrRequest({
          local: false,
          connect: async () => ({ send: async () => reply }),
        }),
      ),
    ).toMatchObject({ status: 503, code: "upstream_unavailable" });
  }
});

test("fails closed when the shared counter cannot be reached or updated", async () => {
  const fail = async () => {
    throw new Error("unavailable");
  };
  for (const connect of [fail, async () => ({ send: fail })]) {
    expect(
      await rejectionOf(reserveOrsrRequest({ local: false, connect })),
    ).toMatchObject({ status: 503, code: "upstream_unavailable" });
  }
});

test("admits a desktop extract and manual reformat within the short window", async () => {
  let now = 0;
  const options = { local: true, testEnvironment: false, now: () => now };

  await Promise.all(
    Array.from({ length: 4 }, () => reserveOrsrRequest(options)),
  );
  now = 29_000;
  await reserveOrsrRequest(options);
  expect(await rejectionOf(reserveOrsrRequest(options))).toMatchObject({
    status: 503,
    code: "upstream_unavailable",
  });

  // Four requests age out. The request delayed until 29 seconds still counts.
  now = 30_000;
  await Promise.all(
    Array.from({ length: 4 }, () => reserveOrsrRequest(options)),
  );
  expect(await rejectionOf(reserveOrsrRequest(options))).toMatchObject({
    status: 503,
    code: "upstream_unavailable",
  });
});

test("enforces the rolling daily request window", async () => {
  let now = 86_400_000;
  const options = { local: true, testEnvironment: false, now: () => now };

  for (let window = 0; window < 20; window += 1) {
    await Promise.all(
      Array.from({ length: 5 }, () => reserveOrsrRequest(options)),
    );
    now += 30_000;
  }
  expect(await rejectionOf(reserveOrsrRequest(options))).toMatchObject({
    status: 503,
    code: "upstream_unavailable",
  });

  now = 2 * 86_400_000;
  await reserveOrsrRequest(options);
});
