import { expect, test } from "bun:test";

import {
  bullMqCommands,
  bullMqGraph,
  hocuspocusRedisCommands,
  ioredisHandshake,
  luaCommands,
  moduleCommands,
} from "./valkey-commands.ts";

const unique = (commands: readonly string[]) =>
  [...new Set(commands)].toSorted();

test("Lua calls by literal, by alias and with a subcommand are read", () => {
  // A call assigned to a local is a call, not an alias of redis.call.
  expect(luaCommands("sample", 'local clock = redis.call("TIME")')).toEqual([
    "TIME",
  ]);
  expect(
    luaCommands(
      "sample",
      [
        "local rcall = redis.call",
        "local hits = tonumber(rcall('HGET', KEYS[1], 'hits'))",
        'redis.pcall("SELECT", tonumber(ARGV[1]))',
        'redis.call("CLIENT", "SETNAME", ARGV[2])',
        'if redis.call("exists", KEYS[1]) == 1 then return 0 end',
      ].join("\n"),
    ).toSorted(),
  ).toEqual(["CLIENT|SETNAME", "EXISTS", "HGET", "SELECT"]);
  // An included script calls through the alias its includer defines.
  expect(luaCommands("sample", 'rcall("LPUSH", KEYS[1])', ["rcall"])).toEqual([
    "LPUSH",
  ]);
});

test("Lua whose command is not a literal fails until it is declared", () => {
  expect(() => luaCommands("sample", "redis.call(cmd, KEYS[1])")).toThrow(
    "sample:cmd: a Lua call's command is not a literal; declare it",
  );
  expect(() =>
    luaCommands("sample", "local rcall = redis.call\npcall(rcall, 'GET', k)"),
  ).toThrow(
    "sample: redis.call or an alias of it is used other than by a call",
  );
  expect(() => luaCommands("sample", "table.insert(t, redis.call)")).toThrow(
    "sample: redis.call or an alias of it is used other than by a call",
  );
  expect(() => luaCommands("sample", 'redis.call("GETT", KEYS[1])')).toThrow(
    'sample: Lua calls "GETT", which is not a command',
  );
});

test("Lua calling through an alias it does not define, or by index, fails", () => {
  expect(() => luaCommands("sample", 'rcall("GET", KEYS[1])')).toThrow(
    "sample: Lua calls rcall without defining it as redis.call or redis.pcall",
  );
  expect(() => luaCommands("sample", 'redis["call"]("GET", KEYS[1])')).toThrow(
    "sample: Lua indexes redis; call redis.call with a literal",
  );
});

// Known modules, each with the commands it sends written out by hand.
const FIXTURES: readonly {
  name: string;
  source: readonly string[];
  commands: readonly string[];
}[] = [
  {
    name: "pub/sub through a coordination client's direct methods",
    source: [
      'import type { ValkeyClient } from "@/api/lib/redis-client";',
      "export const ring = async (client: ValkeyClient) => {",
      '  await client.publish(channel, "ring");',
      "  await client.subscribe(channel, listener);",
      "};",
    ],
    commands: ["PUBLISH", "SUBSCRIBE"],
  },
  {
    name: "a send tuple built apart from the call that forwards it",
    source: [
      'import type { ValkeySendCall } from "@stll/redis-config/commands";',
      'const call: ValkeySendCall = ["HSET", [key, "field", "1"]];',
      "export const write = async (send: Forward) => await send(...call);",
    ],
    commands: ["HSET"],
  },
  {
    name: "a script that calls through its own alias",
    source: [
      "const SCRIPT = `",
      "local rcall = redis.call",
      'rcall("ZADD", KEYS[1], ARGV[1], ARGV[2])',
      "`;",
      'export const add = async (client: Client) => await client.send("EVAL", [SCRIPT, "1", key]);',
    ],
    commands: ["EVAL", "ZADD"],
  },
  {
    name: "a lease script run through collaboration's direct eval",
    source: [
      'const RENEW = `return redis.call("PEXPIRE", KEYS[1], ARGV[1])`;',
      "export const renew = async (redis: LeaseRedis) =>",
      "  await redis.eval(RENEW, 1, key, 1000);",
    ],
    commands: ["EVAL", "PEXPIRE"],
  },
  {
    name: "a command method on collaboration's raw ioredis client",
    source: [
      'import Redis from "ioredis";',
      "const client = new Redis(url);",
      "await client.incr(key);",
      "await client.hset(key, field, value);",
    ],
    commands: ["HSET", "INCR"],
  },
  {
    name: "maps, headers and globals that share a command's name",
    source: [
      "const seen = new Map<string, string>();",
      'seen.set("a", "b");',
      'seen.get("a");',
      'headers.set("content-type", "text/plain");',
      'Reflect.set(target, "onclose", handler);',
      "Object.keys(target);",
    ],
    commands: [],
  },
  {
    name: "a raw client module's globals, imports and overrides",
    source: [
      'import { RedisClient } from "bun";',
      'import { logger } from "@/api/lib/observability/logger";',
      'logger.debug("connected", {});',
      'Reflect.set(client, "onclose", handler);',
      "class Wrapped extends RedisClient {",
      "  override async publish(channel, message) {",
      "    return await super.publish(channel, message);",
      "  }",
      "}",
    ],
    commands: [],
  },
];

test.each(FIXTURES)("$name", ({ source, commands }) => {
  expect(
    unique(moduleCommands("fixture.ts", source.join("\n")).commands),
  ).toEqual([...commands]);
});

test("a raw client's send of a run-time command is counted until declared", () => {
  const sample = moduleCommands(
    "sample.ts",
    [
      'import { RedisClient } from "bun";',
      "const client = new RedisClient(url);",
      "export const run = (command: string) => client.send(command, []);",
    ].join("\n"),
  );
  expect(sample).toMatchObject({ client: "bun", undeclaredSends: 1 });
});

test("Lua with an interpolated command fails", () => {
  expect(() =>
    moduleCommands(
      "sample.ts",
      // `redis.call(${command}, KEYS[1])` as a template literal.
      ["const SCRIPT = `redis.call($", "{command}, KEYS[1])`;"].join(""),
    ),
  ).toThrow("a Lua call's command is not a literal; declare it");
});

/** BullMQ's commands for one module's imports and calls. */
const bullMqOf = (source: string): ReadonlySet<string> => {
  const module = moduleCommands("fixture.ts", source);
  return new Set(
    bullMqCommands({
      imports: new Set(module.bullMq),
      names: new Set(module.methodNames),
    }),
  );
};

const presence = (
  commands: ReadonlySet<string>,
  names: readonly string[],
): Record<string, boolean> =>
  Object.fromEntries(names.map((name) => [name, commands.has(name)]));

test("a worker reaches its loop's commands and nothing it never runs", () => {
  const commands = bullMqOf(
    [
      'import { Worker } from "bullmq";',
      'new Worker("documents", async (job) => job.data);',
    ].join("\n"),
  );
  expect(
    presence(commands, [
      // The adapter runs scripts by hash, loads them, and names its client.
      "EVALSHA",
      "EVAL",
      "SCRIPT|LOAD",
      "CLIENT|SETNAME",
      // A worker blocks on the marker set for its next job.
      "BZPOPMIN",
      // moveToActive and what it includes.
      "RPOPLPUSH",
      "ZPOPMIN",
      "HGETALL",
      // moveToFinished and what it includes.
      "HMGET",
      "XADD",
      "SREM",
      // The relay, orphan cleanup and the worker list.
      "TIME",
      "SCAN",
      "CLIENT|LIST",
      "XREAD",
    ]),
  ).toEqual({
    EVALSHA: true,
    EVAL: true,
    "SCRIPT|LOAD": true,
    "CLIENT|SETNAME": true,
    BZPOPMIN: true,
    RPOPLPUSH: true,
    ZPOPMIN: true,
    HGETALL: true,
    HMGET: true,
    XADD: true,
    SREM: true,
    TIME: false,
    SCAN: false,
    "CLIENT|LIST": false,
    XREAD: false,
  });
});

test("a queue method a module calls adds its commands, under any alias", () => {
  const adding = [
    'import { Queue as JobQueue } from "bullmq";',
    'const queue = new JobQueue("documents");',
    'await queue.add("convert", {});',
  ];
  expect(
    presence(bullMqOf(adding.join("\n")), ["EVALSHA", "CLIENT|LIST"]),
  ).toEqual({ EVALSHA: true, "CLIENT|LIST": false });
  expect(
    presence(bullMqOf([...adding, "await queue.getWorkers();"].join("\n")), [
      "CLIENT|LIST",
    ]),
  ).toEqual({ "CLIENT|LIST": true });
  expect(
    presence(
      bullMqOf([...adding, "const { getWorkers } = queue;"].join("\n")),
      ["CLIENT|LIST"],
    ),
  ).toEqual({ "CLIENT|LIST": true });
});

test("a computed call counts unless it calls into a table the module defines", () => {
  expect(
    moduleCommands(
      "fixture.ts",
      [
        "const HANDLERS = { a: () => 1 };",
        "const key = Symbol('key');",
        "export const run = (kind: 'a', value: { [key]: () => void }) => {",
        "  HANDLERS[kind]();",
        "  value[key]();",
        "  [1][Symbol.iterator]();",
        "};",
      ].join("\n"),
    ).computedCalls,
  ).toEqual([]);
  expect(
    moduleCommands(
      "fixture.ts",
      "export const run = (queue: Record<string, () => void>, method: string) => queue[method]();",
    ).computedCalls,
  ).toEqual(["fixture.ts: queue[method]"]);
});

test("a computed read counts once a binding of it is called", () => {
  const source = (call: string) =>
    [
      "export const run = (queue: Record<string, () => void>, name: string) => {",
      "  const method = queue[name];",
      `  ${call}`,
      "};",
    ].join("\n");
  expect(
    moduleCommands("fixture.ts", source("method();")).computedCalls,
  ).toEqual(["fixture.ts: queue[name]"]);
  expect(
    moduleCommands("fixture.ts", source("return method;")).computedCalls,
  ).toEqual([]);
});

// A BullMQ release reduced to an adapter method and a class that reaches it.
const ADAPTER = [
  "export class BunRedisClient {",
  '  async flushdb(mode) { return this.client.send("FLUSHDB", [mode]); }',
  "}",
].join("\n");

const reachedFrom = (pool: string, more: Record<string, string> = {}) =>
  new Set(
    bullMqCommands(
      { imports: new Set(["Pool"]), names: new Set() },
      bullMqGraph(
        new Map(
          Object.entries({
            "classes/bun-redis-client.js": ADAPTER,
            "classes/pool.js": pool,
            ...more,
          }),
        ),
      ),
    ),
  );

test.each([
  {
    name: "an adapter method read without a call",
    pool: "export class Pool { constructor(client) { this.clear = client.flushdb; } }",
  },
  {
    name: "an adapter method destructured",
    pool: 'export class Pool { constructor(client) { const { flushdb } = client; flushdb("SYNC"); } }',
  },
  {
    name: "a call a module makes as it loads",
    pool: [
      'import { connection } from "./connection";',
      'connection.flushdb("SYNC");',
      "export class Pool {}",
    ].join("\n"),
  },
])("BullMQ reaches $name", ({ pool }) => {
  expect(
    reachedFrom(pool, {
      "classes/connection.js": "export const connection = {};",
    }).has("FLUSHDB"),
  ).toBe(true);
});

test("BullMQ importing a module by a computed name fails", () => {
  expect(() =>
    reachedFrom(
      "export class Pool { async load(name) { return import(name); } }",
    ),
  ).toThrow("imports a module whose name is not a literal");
});

test("collaboration's libraries are read for their commands", () => {
  expect(unique(ioredisHandshake())).toEqual(
    expect.arrayContaining(["AUTH", "CLIENT|SETNAME", "HELLO", "INFO"]),
  );
  // Redlock's scripts select the database inside Lua.
  expect(unique(hocuspocusRedisCommands())).toEqual(
    expect.arrayContaining(["EVALSHA", "PUBLISH", "PUBSUB|NUMSUB", "SELECT"]),
  );
});
