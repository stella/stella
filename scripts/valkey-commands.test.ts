import { expect, test } from "bun:test";

import {
  bullMqCommands,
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

test("a module's sends, client methods and Lua are read", () => {
  const sample = moduleCommands(
    "sample.ts",
    [
      'import { type ValkeyClient } from "@/api/lib/redis-client";',
      'const SCRIPT = `local now = redis.call("TIME")`;',
      "export const run = async (client: ValkeyClient, send: Send) => {",
      '  await client.send("HSET", ["k", "f", "v"]);',
      '  await send("ZADD", ["k", "1", "m"]);',
      "  await client.get(key);",
      '  await client.send("EVAL", [SCRIPT, "0"]);',
      "};",
    ].join("\n"),
  );
  expect(unique(sample.commands)).toEqual([
    "EVAL",
    "GET",
    "HSET",
    "TIME",
    "ZADD",
  ]);
  expect(sample).toMatchObject({ client: undefined, undeclaredSends: 0 });
});

test("a module without a client counts no client methods", () => {
  expect(
    moduleCommands(
      "sample.ts",
      "export const read = (map: Map<string, string>) => map.get(key);",
    ).commands,
  ).toEqual([]);
});

test("a send whose command is not a literal is counted until declared", () => {
  const sample = moduleCommands(
    "sample.ts",
    [
      'import { type ValkeyClient } from "@/api/lib/redis-client";',
      "export const run = (client: ValkeyClient, command: string) =>",
      "  client.send(command, []);",
    ].join("\n"),
  );
  expect(sample.undeclaredSends).toBe(1);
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

test("a module that builds a raw client counts each command method it calls", () => {
  const sample = moduleCommands(
    "sample.ts",
    [
      'import { RedisClient } from "bun";',
      "const client = new RedisClient(url);",
      "await client.hgetall(key);",
      // Neither a global's method nor an override's call to the client it
      // extends is a command of its own.
      'Reflect.set(client, "onclose", handler);',
      "class Wrapped extends RedisClient {",
      "  override async publish(channel, message) {",
      "    return await super.publish(channel, message);",
      "  }",
      "}",
      'await client.send("INFO", ["memory"]);',
    ].join("\n"),
  );
  expect(unique(sample.commands)).toEqual(["HGETALL", "INFO"]);
  expect(sample.client).toBe("bun");
});

test("BullMQ's commands come from its adapter and every script", () => {
  const commands = new Set(bullMqCommands());
  for (const command of [
    // The adapter runs scripts by hash, loads them, and names its client.
    "EVALSHA",
    "EVAL",
    "SCRIPT|LOAD",
    "CLIENT|SETNAME",
    "MULTI",
    "EXEC",
    // Scripts, including the dynamic calls declared for paging and pushing.
    "TIME",
    "SCARD",
    "HLEN",
    "SSCAN",
    "HSCAN",
    "LPUSH",
    "RPUSH",
  ]) {
    expect({ command, used: commands.has(command) }).toEqual({
      command,
      used: true,
    });
  }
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
