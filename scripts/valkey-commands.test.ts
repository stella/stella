import { expect, test } from "bun:test";

import {
  bullMqCommands,
  bullMqGraph,
  hocuspocusRedisCommands,
  identityCommands,
  ioredisHandshake,
  luaCommands,
  moduleCommands,
  unreadImports,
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

test("Lua that builds its command from parts is not a literal", () => {
  expect(() =>
    luaCommands("sample", 'redis.call("GET" .. "RANGE", KEYS[1], 0, 1)'),
  ).toThrow(
    'sample:"GET" .. "RANGE": a Lua call\'s command is not a literal; declare it',
  );
  // A subcommand built from parts grants the container command whole.
  expect(
    luaCommands("sample", 'redis.call("CLIENT", "SETNAME" .. suffix, ARGV[1])'),
  ).toEqual(["CLIENT"]);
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
    name: "command methods called by a quoted name on a raw client",
    source: [
      'import Redis from "ioredis";',
      "const client = new Redis(url);",
      'await client["incr"](key);',
      "await client[`hset`](key, field, value);",
      'await client["publish"](channel, message);',
      // Not a client: an imported module value and a global.
      'import { logger } from "@/api/lib/observability/logger";',
      'logger["set"]("level", "debug");',
      'Reflect["set"](target, "onclose", handler);',
    ],
    commands: ["HSET", "INCR", "PUBLISH"],
  },
  {
    name: "a raw client module's maps and headers",
    source: [
      'import { createCollabRedisClient } from "./redis-client";',
      "const client = createCollabRedisClient(options);",
      "await client.incr(key);",
      'const headers = new Headers({ "Content-Type": "application/json" });',
      'headers.set("Authorization", token);',
      'headers.append("Accept", "application/json");',
      "const peers = new Map<string, Peer>();",
      "peers.get(id);",
      "peers.set(id, peer);",
    ],
    commands: ["INCR"],
  },
  {
    // Each receiver here may hold a client, so its methods count.
    name: "a raw client module's receivers that are not only a built-in",
    source: [
      'import Redis from "ioredis";',
      "let headers = new Headers();",
      'headers.set("Authorization", token);',
      "const peers = new Map();",
      "export const read = (peers: Redis) => peers.get(key);",
      'request.headers.append("Accept", "application/json");',
    ],
    commands: ["APPEND", "GET", "SET"],
  },
  {
    name: "a raw client module whose built-in name is its own class",
    source: [
      'import Redis from "ioredis";',
      "class Map extends Redis {}",
      "const store = new Map();",
      "await store.incr(key);",
    ],
    commands: ["INCR"],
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
  expect(sample).toMatchObject({
    client: "bun",
    undeclaredSends: ["sample.ts: client.send"],
  });
});

test("a declared run-time send covers its own callee, not another send in the file", () => {
  const server = moduleCommands(
    "apps/collab/src/server.ts",
    [
      'import { createCollabRedisClient } from "./redis-client";',
      "peer.send(data);",
      "const client = createCollabRedisClient(options);",
      "export const run = async (command: string) =>",
      "  await client.send(command, []);",
    ].join("\n"),
  );
  expect(server.undeclaredSends).toEqual([
    "apps/collab/src/server.ts: client.send",
  ]);
});

test("a module an identity loads that loads modules the graph cannot follow fails", () => {
  const graph = {
    closure: (start: string) => new Set([start]),
    computedImports: new Set(["apps/collab/src/index.ts", "computed.ts"]),
    failed: new Set(["unresolved.ts"]),
  };
  expect(
    unreadImports(graph, [
      new Set(["computed.ts", "literal.ts"]),
      new Set(["unresolved.ts"]),
    ]),
  ).toEqual([
    "computed.ts (imports a module by a computed name)",
    "unresolved.ts (has an import the graph cannot read or resolve)",
  ]);
  expect(unreadImports(graph, [new Set(["literal.ts"])])).toEqual([]);
  expect(() => identityCommands(graph)).toThrow(
    "Modules a Valkey identity loads that load modules this scan cannot follow; import them by a literal name, or declare them in UNREAD_IMPORTS in scripts/valkey-commands.ts: apps/collab/src/index.ts (imports a module by a computed name)",
  );
});

// Each identity loads only its entrypoints, whose sources a test supplies.
const ENTRYPOINTS_ONLY = {
  closure: (start: string) => new Set([start]),
  computedImports: new Set<string>(),
  failed: new Set<string>(),
};

const sourcesOf =
  (sources: Readonly<Record<string, string>>) => (file: string) =>
    sources[file] ?? "";

test("a raw client's method called by a computed name fails until declared", () => {
  const collab = [
    'import Redis from "ioredis";',
    "const client = new Redis(url);",
    "export const run = async (method: string) => await client[method](key);",
  ].join("\n");
  expect(moduleCommands("sample.ts", collab).computedCalls).toEqual([
    "sample.ts: client[method]",
  ]);
  // Collaboration runs no BullMQ, so only the raw client makes it count.
  expect(() =>
    identityCommands(
      ENTRYPOINTS_ONLY,
      sourcesOf({ "apps/collab/src/index.ts": collab }),
    ),
  ).toThrow(
    "declare the call in COMPUTED_CALLS in scripts/valkey-commands.ts: apps/collab/src/index.ts: client[method]",
  );
});

const RAW_IOREDIS = [
  'import Redis from "ioredis";',
  "const client = new Redis(url);",
];

test.each([
  "client[method](key)",
  "client[method]?.(key)",
  "(client[method] as Call)(key)",
  "client[method]!(key)",
  "(client[method])(key)",
  "client[method].call(client, key)",
  "Reflect.apply(client[method], client, [key])",
  "Reflect.get(client, method)(key)",
  // Kept or passed on, to be called anywhere.
  "client[method]",
  "register(client[method])",
])("a raw client's method read by a computed name as %s counts", (read) => {
  expect(
    moduleCommands(
      "sample.ts",
      [
        ...RAW_IOREDIS,
        `export const run = async (method: string) => await ${read};`,
      ].join("\n"),
    ).computedCalls,
  ).toEqual([
    read.startsWith("Reflect.get")
      ? "sample.ts: Reflect.get(client,method)"
      : "sample.ts: client[method]",
  ]);
});

test("a computed read only counts where it is called, unless a raw client may be read", () => {
  const read = [
    "export const run = (queue: Queue, rows: Row[], method: string, index: number) => {",
    "  const row = rows[index];",
    // A number names no method.
    "  const first = rows[0];",
    "  register(queue[method]);",
    "  return (queue[method] as () => void)();",
    "};",
  ];
  // Without a raw client, only the call can reach a BullMQ method.
  expect(moduleCommands("fixture.ts", read.join("\n")).computedCalls).toEqual([
    "fixture.ts: queue[method]",
  ]);
  expect(
    moduleCommands("fixture.ts", [...RAW_IOREDIS, ...read].join("\n"))
      .computedCalls,
  ).toEqual([
    "fixture.ts: rows[index]",
    "fixture.ts: queue[method]",
    "fixture.ts: queue[method]",
  ]);
});

test("a table or symbol exempts a computed call only where every declaration of its name is one", () => {
  expect(
    moduleCommands(
      "fixture.ts",
      [
        "const ops = [];",
        "const key = Symbol('key');",
        "export const run = (ops: Redis, m: string) => ops[m](k);",
        "export const call = (client: Redis, key: string) => client[key]();",
      ].join("\n"),
    ).computedCalls,
  ).toEqual(["fixture.ts: ops[m]", "fixture.ts: client[key]"]);
  expect(
    moduleCommands(
      "fixture.ts",
      [
        "let HANDLERS = { a: () => 1 };",
        "export const run = (kind: string) => HANDLERS[kind]();",
      ].join("\n"),
    ).computedCalls,
  ).toEqual(["fixture.ts: HANDLERS[kind]"]);
});

test("only a new symbol exempts a computed key, and a table stays exempt when destructured", () => {
  expect(
    moduleCommands(
      "fixture.ts",
      [
        ...RAW_IOREDIS,
        'const key = Symbol.keyFor(Symbol.for("incr"));',
        "export const pick = () => client[key];",
      ].join("\n"),
    ).computedCalls,
  ).toEqual(["fixture.ts: client[key]"]);
  expect(
    moduleCommands(
      "fixture.ts",
      [
        ...RAW_IOREDIS,
        'const key = Symbol.for("incr");',
        "export const pick = () => client[key];",
      ].join("\n"),
    ).computedCalls,
  ).toEqual([]);
  expect(
    moduleCommands(
      "fixture.ts",
      [
        ...RAW_IOREDIS,
        "const handlers = { a: () => 1 };",
        "export const run = (name: string) => {",
        "  const { [name]: chosen } = handlers;",
        "  return chosen;",
        "};",
      ].join("\n"),
    ).computedCalls,
  ).toEqual([]);
});

test("an import's name exempts a receiver only where no binding shadows it", () => {
  expect(
    moduleCommands(
      "fixture.ts",
      [
        ...RAW_IOREDIS,
        'import { logger as client2 } from "@/api/lib/observability/logger";',
        "export const pick = (client2: Redis, name: string) => client2[name];",
      ].join("\n"),
    ).computedCalls,
  ).toEqual(["fixture.ts: client2[name]"]);
  expect(
    moduleCommands(
      "fixture.ts",
      [
        ...RAW_IOREDIS,
        'import { logger } from "@/api/lib/observability/logger";',
        "export const pick = (name: string) => logger[name];",
      ].join("\n"),
    ).computedCalls,
  ).toEqual([]);
});

const METHOD_READS: readonly {
  read: string;
  commands: readonly string[];
}[] = [
  { read: "client.incr(key)", commands: ["INCR"] },
  { read: "client.incr!(key)", commands: ["INCR"] },
  { read: "(client.incr as Incr)(key)", commands: ["INCR"] },
  { read: "(0, client.incr)(key)", commands: ["INCR"] },
  { read: "client.incr.call(client, key)", commands: ["INCR"] },
  { read: "client.incr.apply(client, [key])", commands: ["INCR"] },
  { read: "Reflect.apply(client.incr, client, [key])", commands: ["INCR"] },
  { read: "client.incr.bind(client)", commands: ["INCR"] },
  { read: "register(client.incr)", commands: ["INCR"] },
  { read: "{ const f = client.incr; return f(key); }", commands: ["INCR"] },
  { read: "{ return client.incr; }", commands: ["INCR"] },
  { read: "({ handlers: [client.incr] })", commands: ["INCR"] },
  {
    read: "(() => { const { incr } = client; return incr; })()",
    commands: ["INCR"],
  },
  // The arguments a call spells out still name the subcommand.
  {
    read: 'client.client.call(client, "SETNAME", name)',
    commands: ["CLIENT|SETNAME"],
  },
  // Inspected or replaced, never called.
  { read: 'typeof client.incr === "function"', commands: [] },
  { read: "client.incr.length", commands: [] },
  { read: "client.incr ? 1 : 0", commands: [] },
  { read: "(client.incr, 0)", commands: [] },
  { read: "flag ? client.incr : undefined", commands: ["INCR"] },
  {
    read: "(client.incr = wrap(client.incr.bind(client)))",
    commands: ["INCR"],
  },
];

test.each(METHOD_READS)(
  "a raw client's method read as $read counts its command",
  ({ read, commands }) => {
    expect(
      unique(
        moduleCommands(
          "fixture.ts",
          [...RAW_IOREDIS, `export const run = () => ${read};`].join("\n"),
        ).commands,
      ),
    ).toEqual([...commands]);
  },
);

test.each([
  {
    name: "a binding only compared",
    source: [
      "export const admin = (requester: Requester) => {",
      "  const role = requester?.role;",
      '  if (role === "admin" && typeof role === "string" && role) {',
      '    log("role " + role);',
      // A template literal of `role` and `role.length`.
      ["    return `$", "{role}:$", "{role.length}`;"].join(""),
      "  }",
      "};",
    ],
  },
  {
    name: "a destructured parameter whose properties are read",
    source: ["export const total = ({ memory }: Stats) => memory.total;"],
  },
  {
    name: "a binding never used",
    source: ["export const read = (info: Info) => { const { type } = info; };"],
  },
])(
  "a raw client module's command-named data in $name is not a command",
  ({ source }) => {
    expect(
      moduleCommands("fixture.ts", [...RAW_IOREDIS, ...source].join("\n"))
        .commands,
    ).toEqual([]);
  },
);

test("a command-named binding passed on or returned still counts", () => {
  expect(
    unique(
      moduleCommands(
        "fixture.ts",
        [
          ...RAW_IOREDIS,
          "export const admin = (requester: Requester) => {",
          "  const role = requester.role;",
          "  return allowed(role);",
          "};",
          "export const total = ({ memory }: Stats) => memory;",
        ].join("\n"),
      ).commands,
    ),
  ).toEqual(["MEMORY", "ROLE"]);
});

test.each([
  { name: "an exported const", source: ["export const fetch = client.get;"] },
  { name: "an exported let", source: ["export let wipe = client.flushall;"] },
  { name: "an exported var", source: ["export var wipe = client.flushall;"] },
  {
    name: "an exported destructuring",
    source: ["export const { get } = client;"],
  },
  {
    name: "an exported renamed destructuring",
    source: ["export const { flushall: wipe } = client;"],
  },
  {
    name: "a class field",
    source: ["const m = client.get;", "export class A { run = m; }"],
  },
  {
    name: "a tagged template's expression",
    source: [["export const go = () => run`$", "{client.get}`;"].join("")],
  },
  {
    name: "a tagged template's expression through a binding",
    source: [
      "const m = client.get;",
      ["export const go = () => run`$", "{m}`;"].join(""),
    ],
  },
  {
    name: "a call through a computed `call`",
    source: [
      'const c = "call";',
      "const m = client.get;",
      "export const go = () => m[c](client, key);",
    ],
  },
])("a kept method in $name may be called", ({ source }) => {
  expect(
    unique(
      moduleCommands("fixture.ts", [...RAW_IOREDIS, ...source].join("\n"))
        .commands,
    ).filter((command) => command === "GET" || command === "FLUSHALL"),
  ).toHaveLength(1);
});

test.each([
  ["a class field's computed key", "export class A { [m] = 1; }"],
  ["an object's computed key", "export const shape = { [m]: 1 };"],
])("a method used only as %s is not kept", (_name, use) => {
  expect(
    moduleCommands(
      "fixture.ts",
      [...RAW_IOREDIS, "const m = client.get;", use].join("\n"),
    ).commands,
  ).not.toContain("GET");
});

test("a bound send with a spelled-out command sends that command", () => {
  expect(
    moduleCommands(
      "fixture.ts",
      [
        ...RAW_IOREDIS,
        'export const take = (key: string) => client.send.bind(client, "GETDEL", [key])();',
        'export const later = client.send.bind(client)("GETDEL", ["k"]);',
      ].join("\n"),
    ),
  ).toMatchObject({ commands: ["GETDEL", "GETDEL"], undeclaredSends: [] });
  // Kept for later, the bound method may get any further arguments.
  expect(
    moduleCommands(
      "fixture.ts",
      [...RAW_IOREDIS, "export const put = client.set.bind(client, key);"].join(
        "\n",
      ),
    ).commands,
  ).toContain("SET");
});

test("Reflect.get with a spelled-out name reads that method", () => {
  expect(
    moduleCommands(
      "fixture.ts",
      [
        ...RAW_IOREDIS,
        'export const bump = (key: string) => Reflect.get(client, "incr").call(client, key);',
      ].join("\n"),
    ).commands,
  ).toContain("INCR");
});

test("Reflect.get of spread arguments is a computed call", () => {
  expect(
    moduleCommands(
      "fixture.ts",
      "export const go = (a: [object, string]) => Reflect.get(...a)(key);",
    ).computedCalls,
  ).toEqual(["fixture.ts: Reflect.get(...a)"]);
});

test("a data read declaration counts only reads it keeps from counting, as often as declared", () => {
  const file = "apps/api/src/handlers/data-exports/data-export-worker.ts";
  const key = `${file}: requester?.role`;
  const sample = (body: readonly string[]) => {
    const used = new Set<string>();
    const result = moduleCommands(
      file,
      [
        ...RAW_IOREDIS,
        "export const allowed = (requester: Requester) => {",
        ...body,
        "};",
      ].join("\n"),
      used,
    );
    return { used: used.has(key), result };
  };
  // A read the data rule already clears leaves the declaration unused.
  const compared = sample([
    "  const role = requester?.role;",
    '  return role === "admin";',
  ]);
  expect(compared.used).toBe(false);
  expect(compared.result.commands).toEqual([]);
  const twice = sample([
    "  const role = requester?.role;",
    "  const again = requester?.role;",
    "  return check(role, again);",
  ]);
  expect(twice.result.miscountedDataReads).toEqual([
    `${key} (2 reads; DATA_READS declares 1)`,
  ]);
});

test("a declared data read is not a command; the same read elsewhere is", () => {
  const source = [
    ...RAW_IOREDIS,
    "export const allowed = (requester: Requester) => {",
    "  const role = requester?.role;",
    "  return hasPermission(role);",
    "};",
  ].join("\n");
  expect(
    moduleCommands(
      "apps/api/src/handlers/data-exports/data-export-worker.ts",
      source,
    ).commands,
  ).toEqual([]);
  expect(moduleCommands("fixture.ts", source).commands).toEqual(["ROLE"]);
});

test("a coordination client's method read without a call counts its command", () => {
  expect(
    moduleCommands(
      "fixture.ts",
      "export const wire = (client: ValkeyClient) => { const { publish } = client; register(publish); return client.eval!; };",
    ).commands.toSorted(),
  ).toEqual(["EVAL", "PUBLISH"]);
});

test.each([
  { send: "client.send!(command, [])", key: "client.send" },
  { send: "(client.send as Send)(command, [])", key: "client.send" },
  { send: "client.send.call(client, command, [])", key: "client.send" },
  { send: "client.send.apply(client, [command, []])", key: "client.send" },
  { send: "register(client.send)", key: "client.send" },
  { send: "(() => { const { send } = client; return send; })()", key: "send" },
])(
  "a raw client's send as $send is counted until declared",
  ({ send, key }) => {
    expect(
      moduleCommands(
        "sample.ts",
        [
          'import { RedisClient } from "bun";',
          "const client = new RedisClient(url);",
          `export const run = (command: string) => ${send};`,
        ].join("\n"),
      ).undeclaredSends,
    ).toEqual([`sample.ts: ${key}`]);
  },
);

test("a raw client's send through .call names its literal command", () => {
  const sample = moduleCommands(
    "sample.ts",
    [
      'import { RedisClient } from "bun";',
      "const client = new RedisClient(url);",
      'export const run = () => client.send.call(client, "GETDEL", [key]);',
    ].join("\n"),
  );
  expect(unique(sample.commands)).toEqual(["GETDEL"]);
  expect(sample.undeclaredSends).toEqual([]);
});

test("a declared run-time send covers only as many call sites as it declares", () => {
  expect(
    moduleCommands(
      "apps/collab/src/server.ts",
      [
        'import { createCollabRedisClient } from "./redis-client";',
        "peer.send(data);",
        "peer.send(other);",
      ].join("\n"),
    ).undeclaredSends,
  ).toEqual([
    "apps/collab/src/server.ts: peer.send (2 call sites; DYNAMIC_SENDS declares 1)",
  ]);
});

test("a callee's key compacts its code but keeps its strings verbatim", () => {
  const key = (index: string) =>
    moduleCommands(
      "fixture.ts",
      `export const run = (handlers: Handlers, key: string) => handlers[${index}]();`,
    ).computedCalls;
  expect(key(' key === "a  b" ? "x" : key ')).toEqual([
    'fixture.ts: handlers[key==="a  b"?"x":key]',
  ]);
  expect(key('key==="a b"?"x":key')).toEqual([
    'fixture.ts: handlers[key==="a b"?"x":key]',
  ]);
});

test("a declaration a read outside the scan used still counts as unused", () => {
  // A read made on its own uses the declaration for that read only.
  expect(
    moduleCommands(
      "apps/collab/src/server.ts",
      [
        'import { createCollabRedisClient } from "./redis-client";',
        "peer.send(data);",
      ].join("\n"),
    ).undeclaredSends,
  ).toEqual([]);
  // A scan whose modules send nothing uses none of the repository's sends.
  expect(() => identityCommands(ENTRYPOINTS_ONLY, sourcesOf({}))).toThrow(
    "apps/collab/src/server.ts: peer.send",
  );
  // So does a data read no module makes.
  expect(() => identityCommands(ENTRYPOINTS_ONLY, sourcesOf({}))).toThrow(
    "apps/api/src/handlers/data-exports/data-export-worker.ts: requester?.role",
  );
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
