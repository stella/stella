import { Result } from "better-result";
import { expect, jest, test } from "bun:test";

import {
  VALKEY_INFO_MEMORY_REPLY,
  valkeyInfoMemoryReplyWithPolicy,
} from "./info-memory.test-support";
import {
  createStorePolicy,
  readStorePolicyReply,
  type StorePolicyObservation,
  type StorePolicyStatus,
  StoreUnavailableError,
} from "./store-policy";

for (const reported of [
  "allkeys-lru",
  "allkeys-lfu",
  "volatile-lru",
  "volatile-lfu",
  "allkeys-random",
  "volatile-random",
  "volatile-ttl",
]) {
  test(`durable coordination refuses ${reported}`, async () => {
    const observed: StorePolicyStatus[] = [];
    const policy = createStorePolicy({
      storeClass: "durable-coordination",
      inspect: async () => `# Memory\r\nmaxmemory_policy:${reported}\r\n`,
      observe: ({ status }) => {
        observed.push(status);
      },
    });
    const refused1 = await Result.tryPromise({
      try: async () => {
        await policy.assertAllowed();
      },
      catch: (error: unknown) => error,
    });
    expect(refused1.isErr()).toBe(true);
    if (refused1.isErr()) {
      expect(refused1.error).toBeInstanceOf(StoreUnavailableError);
    }
    const refused2 = await Result.tryPromise({
      try: async () => {
        await policy.assertAllowed();
      },
      catch: (error: unknown) => error,
    });
    expect(refused2.isErr()).toBe(true);
    if (refused2.isErr()) {
      expect(refused2.error).toMatchObject({
        reason: "unavailable",
      });
    }
    expect(observed).toEqual(["refused"]);
  });
}

test("cache commands never inspect or refuse a store", async () => {
  let inspected = 0;
  const observed: StorePolicyStatus[] = [];
  const policy = createStorePolicy({
    storeClass: "cache",
    inspect: async () => {
      inspected += 1;
      return "maxmemory_policy:allkeys-lru\r\n";
    },
    observe: ({ status }) => {
      observed.push(status);
    },
  });
  await policy.assertAllowed();
  policy.invalidate();
  await policy.assertAllowed();
  expect(inspected).toBe(0);
  expect(observed).toEqual([]);
});

test("one inspection serves concurrent operations and refreshes after reconnect or a minute", async () => {
  let now = 0;
  let reported = "noeviction";
  let inspected = 0;
  const observed: StorePolicyStatus[] = [];
  const policy = createStorePolicy({
    storeClass: "durable-coordination",
    now: () => now,
    inspect: async () => {
      inspected += 1;
      return `maxmemory_policy:${reported}\r\n`;
    },
    observe: ({ status }) => {
      observed.push(status);
    },
  });
  await Promise.all(
    Array.from({ length: 20 }, async () => await policy.assertAllowed()),
  );
  expect(inspected).toBe(1);
  reported = "allkeys-lru";
  now = 59_999;
  await policy.assertAllowed();
  expect(inspected).toBe(1);
  now = 60_000;
  const refused3 = await Result.tryPromise({
    try: async () => {
      await policy.assertAllowed();
    },
    catch: (error: unknown) => error,
  });
  expect(refused3.isErr()).toBe(true);
  if (refused3.isErr()) {
    expect(refused3.error).toBeInstanceOf(StoreUnavailableError);
  }
  reported = "noeviction";
  policy.invalidate();
  await policy.assertAllowed();
  expect(inspected).toBe(3);
  expect(observed).toEqual(["allowed", "refused", "allowed"]);
});

const realReply = VALKEY_INFO_MEMORY_REPLY;

test("the INFO memory reply Bun reads from Valkey reports its policy", () => {
  expect(realReply).toContain("\r\n");
  expect(readStorePolicyReply(realReply)).toEqual({ status: "allowed" });
  expect(
    readStorePolicyReply(valkeyInfoMemoryReplyWithPolicy("allkeys-lru")),
  ).toEqual({ status: "refused", policy: "allkeys-lru" });
});

for (const [label, reply, reason] of [
  ["a missing reply", undefined, "reply-not-text"],
  ["a number", 5, "reply-not-text"],
  ["the reply as bytes", Buffer.from(realReply), "reply-not-text"],
  [
    "a reply without the policy line",
    "# Memory\r\nused_memory:1\r\n",
    "policy-missing",
  ],
  ["an empty policy", "maxmemory_policy:\r\n", "policy-missing"],
] as const) {
  test(`${label} is unreadable, not an unknown store, and stays available`, async () => {
    const observed: StorePolicyObservation[] = [];
    const policy = createStorePolicy({
      storeClass: "durable-coordination",
      inspect: async () => reply,
      observe: (observation) => {
        observed.push(observation);
      },
    });
    await policy.assertAllowed();
    expect(observed).toEqual([{ status: "unreadable", reason }]);
  });
}

test("a store that refuses or does not answer the inspection is unknown, with the reason", async () => {
  for (const [inspect, reason] of [
    [
      async () =>
        await Promise.reject(
          new StoreUnavailableError({
            message: "INFO denied",
            reason: "unavailable",
          }),
        ),
      "inspect-failed",
    ],
    [async () => await new Promise<never>(() => {}), "timeout"],
  ] as const) {
    const observed: StorePolicyObservation[] = [];
    const policy = createStorePolicy({
      storeClass: "durable-coordination",
      inspect,
      observe: (observation) => {
        observed.push(observation);
      },
    });
    await policy.assertAllowed();
    expect(observed).toEqual([{ status: "unknown", reason }]);
  }
});

test("a connection still opening does not spend the inspection's time", async () => {
  for (const [reported, expected] of [
    ["noeviction", { status: "allowed" }],
    ["allkeys-lru", { status: "refused", policy: "allkeys-lru" }],
  ] as const) {
    jest.useFakeTimers();
    const opening = Promise.withResolvers<undefined>();
    const connectStarted = Promise.withResolvers<undefined>();
    const observed: StorePolicyObservation[] = [];
    const policy = createStorePolicy({
      storeClass: "durable-coordination",
      connection: {
        open: async () => {
          connectStarted.resolve(undefined);
          await opening.promise;
        },
        isOpen: () => false,
        reopenInBackground: () => undefined,
      },
      inspect: async () => valkeyInfoMemoryReplyWithPolicy(reported),
      observe: (observation) => {
        observed.push(observation);
      },
    });
    try {
      const checking = Result.tryPromise({
        try: async () => {
          await policy.assertAllowed();
        },
        catch: (error: unknown) => error,
      });
      await connectStarted.promise;
      // Past the 250 ms INFO budget, inside the connection's own budget.
      jest.advanceTimersByTime(600);
      opening.resolve(undefined);
      const checked = await checking;
      expect(checked.isErr()).toBe(expected.status === "refused");
      expect(observed).toEqual([expected]);
    } finally {
      jest.useRealTimers();
    }
  }
});

test("an unreadable refreshed policy permits operations after a refusal", async () => {
  let reply = "maxmemory_policy:allkeys-lru\r\n";
  const policy = createStorePolicy({
    storeClass: "durable-coordination",
    inspect: async () => reply,
    observe: () => {},
  });
  const refused4 = await Result.tryPromise({
    try: async () => {
      await policy.assertAllowed();
    },
    catch: (error: unknown) => error,
  });
  expect(refused4.isErr()).toBe(true);
  if (refused4.isErr()) {
    expect(refused4.error).toBeInstanceOf(StoreUnavailableError);
  }
  reply = "# Memory\r\n";
  policy.invalidate();
  await policy.assertAllowed();
});

test("a reconnect during inspection waits for the replacement policy", async () => {
  const first = Promise.withResolvers<unknown>();
  let inspections = 0;
  const observed: StorePolicyStatus[] = [];
  const policy = createStorePolicy({
    storeClass: "durable-coordination",
    inspect: async () => {
      inspections += 1;
      return inspections === 1
        ? await first.promise
        : "maxmemory_policy:allkeys-lru\r\n";
    },
    observe: ({ status }) => {
      observed.push(status);
    },
  });
  const operation = policy.assertAllowed();
  policy.invalidate();
  first.resolve("maxmemory_policy:noeviction\r\n");
  const refused5 = await Result.tryPromise({
    try: async () => {
      await operation;
    },
    catch: (error: unknown) => error,
  });
  expect(refused5.isErr()).toBe(true);
  if (refused5.isErr()) {
    expect(refused5.error).toBeInstanceOf(StoreUnavailableError);
  }
  expect(inspections).toBe(2);
  expect(observed).toEqual(["refused"]);
});

test("a connection that does not open within its budget is unknown, not connected, and stays available", async () => {
  jest.useFakeTimers();
  const connectStarted = Promise.withResolvers<undefined>();
  let inspected = 0;
  const observed: StorePolicyObservation[] = [];
  const policy = createStorePolicy({
    storeClass: "durable-coordination",
    connection: {
      open: async () => {
        connectStarted.resolve(undefined);
        await new Promise<never>(() => {});
      },
      isOpen: () => false,
      reopenInBackground: () => undefined,
    },
    inspect: async () => {
      inspected += 1;
      return VALKEY_INFO_MEMORY_REPLY;
    },
    observe: (observation) => {
      observed.push(observation);
    },
  });
  try {
    const checking = policy.assertAllowed();
    await connectStarted.promise;
    jest.advanceTimersByTime(1000);
    await checking;
    expect(inspected).toBe(0);
    expect(observed).toEqual([{ status: "unknown", reason: "not-connected" }]);
  } finally {
    jest.useRealTimers();
  }
});

test("a connection that fails to open is unknown, not connected, without an inspection", async () => {
  let inspected = 0;
  const observed: StorePolicyObservation[] = [];
  const policy = createStorePolicy({
    storeClass: "durable-coordination",
    connection: {
      open: async () => {
        await Promise.reject(new Error("connection refused"));
      },
      isOpen: () => false,
      reopenInBackground: () => undefined,
    },
    inspect: async () => {
      inspected += 1;
      return VALKEY_INFO_MEMORY_REPLY;
    },
    observe: (observation) => {
      observed.push(observation);
    },
  });
  await policy.assertAllowed();
  expect(inspected).toBe(0);
  expect(observed).toEqual([{ status: "unknown", reason: "not-connected" }]);
});

test("the open event of the connection an inspection opened supersedes it, and the open connection is inspected once", async () => {
  let opened = false;
  let inspected = 0;
  const observed: StorePolicyObservation[] = [];
  const policy = createStorePolicy({
    storeClass: "durable-coordination",
    connection: {
      open: async () => {
        if (!opened) {
          opened = true;
          // The client's open event, as the coordination client wires it.
          policy.invalidate();
        }
      },
      isOpen: () => false,
      reopenInBackground: () => undefined,
    },
    inspect: async () => {
      inspected += 1;
      return valkeyInfoMemoryReplyWithPolicy("allkeys-lru");
    },
    observe: (observation) => {
      observed.push(observation);
    },
  });
  const checked = await Result.tryPromise({
    try: async () => {
      await policy.assertAllowed();
    },
    catch: (error: unknown) => error,
  });
  expect(checked.isErr()).toBe(true);
  expect(inspected).toBe(1);
  expect(observed).toEqual([{ status: "refused", policy: "allkeys-lru" }]);
});

test("once a tried connection is closed, a command answers unavailable at once and only the process reopens it", async () => {
  let open = true;
  // The process's reopens, started and never awaited by a command.
  const reopens: Promise<void>[] = [];
  let opens = 0;
  const policy = createStorePolicy({
    storeClass: "durable-coordination",
    connection: {
      open: async () => {
        opens += 1;
        // The reopen the process runs: it never answers here.
        if (!open) {
          await new Promise<never>(() => {});
        }
      },
      isOpen: () => open,
      reopenInBackground: (reopen) => {
        reopens.push(reopen());
      },
    },
    inspect: async () => VALKEY_INFO_MEMORY_REPLY,
    observe: () => {},
  });
  await policy.assertAllowed();
  expect(opens).toBe(1);

  // The client dropped; its close event invalidates the inspection.
  open = false;
  policy.invalidate();
  const refusals = await Promise.all(
    Array.from(
      { length: 3 },
      async () =>
        await Result.tryPromise({
          try: async () => {
            await policy.assertAllowed();
          },
          catch: (error: unknown) => error,
        }),
    ),
  );
  for (const refusal of refusals) {
    expect(refusal.isErr() && refusal.error).toBeInstanceOf(
      StoreUnavailableError,
    );
  }
  // One reopen, handed to the process; no command waited for it.
  expect(reopens).toHaveLength(1);
  expect(opens).toBe(2);

  open = true;
  policy.invalidate();
  await policy.assertAllowed();
});
