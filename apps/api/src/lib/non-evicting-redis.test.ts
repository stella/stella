import { describe, expect, test } from "bun:test";

import type { ValkeySendCall } from "@stll/redis-config/commands";
import { coordinationKey } from "@stll/redis-config/keys";
import type { StorePolicyObservation } from "@stll/redis-config/store-policy";

import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { nonEvictingRedis } from "@/api/lib/non-evicting-redis";

const RAW_READ_KEY = coordinationKey({
  scope: "action-admission",
  slot: "raw-read",
});

const fixture = (initialInfo: unknown) => {
  let info = initialInfo;
  let infoCalls = 0;
  let commands = 0;
  let refresh = () => {};
  let cancelled = false;
  const observations: StorePolicyObservation[] = [];
  const client = {
    send: async (...[command]: ValkeySendCall) => {
      if (command === "INFO") {
        infoCalls += 1;
        if (info instanceof Error) {
          throw info;
        }
        return info;
      }
      commands += 1;
      return "OK";
    },
  };
  const store = nonEvictingRedis({
    connection: { ready: async () => client, close: () => {} },
    observe: (observation) => {
      observations.push(observation);
    },
    scheduleRefresh: (callback) => {
      refresh = callback;
      return () => {
        cancelled = true;
      };
    },
  });
  return {
    client,
    store,
    observations,
    stats: () => ({ infoCalls, commands, cancelled }),
    change: (reply: unknown) => {
      info = reply;
    },
    refresh: () => refresh(),
  };
};

describe("non-evicting admission coordination", () => {
  for (const lineEnding of ["\n", "\r\n"]) {
    test(`noeviction allows commands and shares the check (${JSON.stringify(lineEnding)})`, async () => {
      const f = fixture(
        `# Memory${lineEnding}maxmemory_policy:noeviction${lineEnding}`,
      );
      const clients = await Promise.all([f.store.ready(), f.store.ready()]);
      for (const ready of clients) {
        const client = ready.unwrap();
        expect((await client.send("EVAL", [])).unwrap()).toBe("OK");
      }
      expect(f.stats()).toMatchObject({ infoCalls: 1, commands: 2 });
      expect(f.observations).toEqual([{ status: "allowed" }]);
      f.store.close();
      expect(f.stats().cancelled).toBe(true);
    });
  }

  test("an evicting policy refuses admission without blocking cache commands", async () => {
    const f = fixture("maxmemory_policy:allkeys-lru\r\n");
    const client = (await f.store.ready()).unwrap();
    expect(
      (await client.send("EVAL", [])).match({
        ok: () => undefined,
        err: (error) => error,
      }),
    ).toMatchObject({
      _tag: "ActionAdmissionError",
      reason: "configuration_incomplete",
      message: expect.stringContaining("maxmemory-policy noeviction"),
    });
    expect(f.stats().commands).toBe(0);
    expect(f.observations).toEqual([
      { status: "refused", policy: "allkeys-lru" },
    ]);
    expect(await f.client.send("GET", [RAW_READ_KEY])).toBe("OK");
    f.store.close();
  });

  for (const [reply, observation] of [
    [
      "# Memory\r\nused_memory:1\r\n",
      { status: "unreadable", reason: "policy-missing" },
    ],
    [
      "maxmemory_policy:\r\n",
      { status: "unreadable", reason: "policy-missing" },
    ],
    [null, { status: "unreadable", reason: "reply-not-text" }],
    [
      new TypeError("INFO denied"),
      { status: "unknown", reason: "inspect-failed" },
    ],
  ] as const) {
    test(`an uninspectable policy says why and allows commands (${String(reply)})`, async () => {
      const f = fixture(reply);
      const client = (await f.store.ready()).unwrap();
      expect((await client.send("EVAL", [])).unwrap()).toBe("OK");
      expect(f.observations).toEqual([observation]);
      f.store.close();
    });
  }

  test("refresh refuses existing clients, recovers, and stops on close", async () => {
    const f = fixture("maxmemory_policy:noeviction\n");
    const client = (await f.store.ready()).unwrap();
    for (const policy of ["allkeys-lru", "noeviction", "volatile-lru"]) {
      f.change(`maxmemory_policy:${policy}\n`);
      f.refresh();
      await f.store.ready();
      if (policy === "noeviction") {
        expect((await client.send("EVAL", [])).unwrap()).toBe("OK");
      } else {
        expect(
          (await client.send("EVAL", [])).match({
            ok: () => undefined,
            err: (error) => error,
          }),
        ).toBeInstanceOf(ActionAdmissionError);
      }
    }
    expect(f.stats().infoCalls).toBe(4);
    f.store.close();
    f.refresh();
    expect(f.stats().infoCalls).toBe(4);
  });

  test("replacement connections are checked independently", async () => {
    const good = fixture("maxmemory_policy:noeviction\n");
    const bad = fixture("maxmemory_policy:allkeys-lru\n");
    let client = good.client;
    let refresh = () => {};
    const store = nonEvictingRedis({
      connection: { ready: async () => client, close: () => {} },
      observe: () => {},
      scheduleRefresh: (callback) => {
        refresh = callback;
        return () => {};
      },
    });
    expect(
      (await (await store.ready()).unwrap().send("EVAL", [])).unwrap(),
    ).toBe("OK");
    client = bad.client;
    const replacement = (await store.ready()).unwrap();
    expect(
      (await replacement.send("EVAL", [])).match({
        ok: () => undefined,
        err: (error) => error,
      }),
    ).toBeInstanceOf(ActionAdmissionError);
    bad.change("maxmemory_policy:noeviction\n");
    refresh();
    await store.ready();
    expect((await replacement.send("EVAL", [])).unwrap()).toBe("OK");
    expect(good.stats().infoCalls).toBe(1);
    expect(bad.stats().infoCalls).toBe(2);
    store.close();
  });

  test("pending refresh coalesces and holds existing commands until inspection completes", async () => {
    const f = fixture("maxmemory_policy:noeviction\n");
    const client = (await f.store.ready()).unwrap();
    const pending = Promise.withResolvers<string>();
    f.change(pending.promise);
    f.refresh();
    f.refresh();
    const command = client.send("EVAL", []);
    const readiness = f.store.ready();
    expect(f.stats()).toMatchObject({ infoCalls: 2, commands: 0 });
    pending.resolve("maxmemory_policy:allkeys-lru\n");
    await readiness;
    expect(
      (await command).match({ ok: () => undefined, err: (error) => error }),
    ).toBeInstanceOf(ActionAdmissionError);
    expect(f.stats()).toMatchObject({ infoCalls: 2, commands: 0 });
    f.store.close();
  });

  test("INFO timeout warns without blocking admission", async () => {
    const f = fixture(new Promise<never>(() => {}));
    const client = (await f.store.ready()).unwrap();
    expect((await client.send("EVAL", [])).unwrap()).toBe("OK");
    expect(f.observations).toEqual([{ status: "unknown", reason: "timeout" }]);
    f.store.close();
  });

  test("an uninspectable refresh follows the documented unknown-policy behavior", async () => {
    const f = fixture("maxmemory_policy:allkeys-lru\n");
    const client = (await f.store.ready()).unwrap();
    f.change(new TypeError("INFO denied"));
    f.refresh();
    expect((await client.send("EVAL", [])).unwrap()).toBe("OK");
    expect(f.observations).toEqual([
      { status: "refused", policy: "allkeys-lru" },
      { status: "unknown", reason: "inspect-failed" },
    ]);
    f.store.close();
  });

  test("close abandons pending inspection and refuses old facades", async () => {
    const f = fixture("maxmemory_policy:noeviction\n");
    const client = (await f.store.ready()).unwrap();
    const pending = Promise.withResolvers<string>();
    f.change(pending.promise);
    f.refresh();
    const waiting = f.store.ready();
    // Let readiness obtain its connection before it is closed.
    await Promise.resolve();
    f.store.close();
    pending.resolve("maxmemory_policy:noeviction\n");
    expect(
      (await waiting).match({ ok: () => undefined, err: (error) => error }),
    ).toMatchObject({
      _tag: "RedisClientClosedError",
    });
    expect(
      (await client.send("EVAL", [])).match({
        ok: () => undefined,
        err: (error) => error,
      }),
    ).toMatchObject({
      _tag: "RedisClientClosedError",
    });
    expect(f.stats().commands).toBe(0);
  });

  test("same-client reconnect inspects the new server before commands resume", async () => {
    const f = fixture("maxmemory_policy:noeviction\n");
    let reconnect = () => {};
    let disposed = false;
    const client = {
      ...f.client,
      onReconnect: (callback: () => void) => {
        reconnect = callback;
        return () => {
          disposed = true;
        };
      },
    };
    const store = nonEvictingRedis({
      connection: { ready: async () => client, close: () => {} },
      observe: () => {},
      scheduleRefresh: () => () => {},
    });
    const facade = (await store.ready()).unwrap();
    f.change("maxmemory_policy:allkeys-lru\n");
    reconnect();
    expect(
      (await facade.send("EVAL", [])).match({
        ok: () => undefined,
        err: (error) => error,
      }),
    ).toBeInstanceOf(ActionAdmissionError);
    expect(f.stats()).toMatchObject({ infoCalls: 2, commands: 0 });
    store.close();
    expect(disposed).toBe(true);
  });
  test("reconnect during an inspection waits for a fresh policy after the old timeout", async () => {
    const f = fixture("maxmemory_policy:noeviction\n");
    const old = Promise.withResolvers<string>();
    let reconnect = () => {};
    let refresh = () => {};
    const observations: StorePolicyObservation[] = [];
    const client = {
      ...f.client,
      onReconnect: (callback: () => void) => {
        reconnect = callback;
        return () => {};
      },
    };
    const store = nonEvictingRedis({
      connection: { ready: async () => client, close: () => {} },
      observe: (observation) => {
        observations.push(observation);
      },
      scheduleRefresh: (callback) => {
        refresh = callback;
        return () => {};
      },
    });
    try {
      const facade = (await store.ready()).unwrap();
      f.change(old.promise);
      refresh();
      expect(f.stats().infoCalls).toBe(2);
      f.change("maxmemory_policy:allkeys-lru\n");
      reconnect();
      reconnect();
      const waiting = facade.send("EVAL", []);
      expect(
        (await waiting).match({ ok: () => undefined, err: (error) => error }),
      ).toBeInstanceOf(ActionAdmissionError);
      expect(f.stats()).toMatchObject({ infoCalls: 3, commands: 0 });
      expect(observations).toEqual([
        { status: "allowed" },
        { status: "refused", policy: "allkeys-lru" },
      ]);
      old.resolve("maxmemory_policy:noeviction\n");
      await Promise.resolve();
      expect(
        (await facade.send("EVAL", [])).match({
          ok: () => undefined,
          err: (error) => error,
        }),
      ).toBeInstanceOf(ActionAdmissionError);
      expect(f.stats()).toMatchObject({ infoCalls: 3, commands: 0 });
    } finally {
      store.close();
    }
  });
});
