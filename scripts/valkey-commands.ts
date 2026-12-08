// The Valkey commands each identity's processes send, derived from the code
// they load: the commands its own modules send or call on a Valkey client,
// every `redis.call` in the Lua scripts they carry, what the client libraries
// send on connect, and BullMQ's commands, read from the BullMQ release itself.
// valkey-acl-manifest.ts writes them next to each identity's keys and
// channels, so a command a process needs cannot be missing from its grants.

import { panic } from "better-result";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import {
  VALKEY_CLIENT_METHODS,
  VALKEY_COMMANDS,
} from "@stll/redis-config/commands";
import type { ValkeyIdentity } from "@stll/redis-config/valkey-identity";

import {
  type Node,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";
import { buildImportGraph } from "./api-test-impact.ts";
import { IDENTITY_ENTRYPOINTS } from "./valkey-identity-entrypoints.ts";

const ROOT = path.join(import.meta.dirname, "..");

const packageDir = (name: string, from: string): string => {
  const require = createRequire(path.join(from, "package.json"));
  return path.dirname(require.resolve(`${name}/package.json`));
};

const IOREDIS_DIR = packageDir("ioredis", path.join(ROOT, "apps/collab"));
const BULLMQ_DIR = packageDir("bullmq", path.join(ROOT, "apps/api"));
const HOCUSPOCUS_REDIS_DIR = packageDir(
  "@hocuspocus/extension-redis",
  path.join(ROOT, "apps/collab"),
);
const REDLOCK_DIR = packageDir("@sesamecare-oss/redlock", HOCUSPOCUS_REDIS_DIR);

type CommandSpec = { arity?: number; subcommands?: Record<string, unknown> };

/** Every Valkey command, lowercased, as the ioredis command table lists it. */
const COMMAND_TABLE: Record<string, CommandSpec> = JSON.parse(
  readFileSync(
    path.join(
      packageDir("@ioredis/commands", IOREDIS_DIR),
      "built/commands.json",
    ),
    "utf-8",
  ),
);

export const isValkeyCommand = (name: string): boolean =>
  Object.hasOwn(COMMAND_TABLE, name.toLowerCase());

/**
 * A command as an ACL grant names it: `CLIENT|SETNAME` for a container
 * command whose subcommand is known, the bare command otherwise.
 */
export const commandName = (name: string, subcommand?: string): string => {
  const command = name.toLowerCase();
  const spec =
    COMMAND_TABLE[command] ?? panic(`"${name}" is not a Valkey command`);
  const sub = subcommand?.toLowerCase();
  return sub !== undefined &&
    spec.subcommands !== undefined &&
    Object.hasOwn(spec.subcommands, sub)
    ? `${command.toUpperCase()}|${sub.toUpperCase()}`
    : command.toUpperCase();
};

// --- Lua ----------------------------------------------------------------

/**
 * Lua calls whose command is a variable, with every command it can hold,
 * keyed by `<file>:<expression>`. A dynamic call missing here fails.
 */
export const DYNAMIC_LUA_COMMANDS: Record<string, readonly string[]> = {
  // BullMQ pages a set with SSCAN and a hash with HSCAN, counting with
  // SCARD or HLEN to match.
  "bullmq:commands/paginate-1.lua:countCommand": ["SCARD", "HLEN"],
  "bullmq:commands/includes/findPage.lua:command": ["SSCAN", "HSCAN"],
  // Every caller passes 'RPUSH' for a LIFO job and 'LPUSH' otherwise.
  "bullmq:commands/includes/addJobInTargetList.lua:pushCmd": ["LPUSH", "RPUSH"],
};

// The DYNAMIC_LUA_COMMANDS and DYNAMIC_SENDS entries a scan has used.
const usedDeclarations = new Set<string>();

const LUA_CALL = /\bredis\s*\.\s*p?call\b/gu;
// Text that may be Lua calling Valkey: `redis.` or `redis[`, or the `rcall`
// alias scripts conventionally define.
const LUA_SUSPECT = /\bredis\s*[.[]|\brcall\b/u;
const LUA_ALIAS =
  /\blocal\s+([A-Za-z_]\w*)\s*=\s*redis\s*\.\s*p?call\b(?!\s*\()/gu;
// The command argument, a quoted name or anything up to the next separator,
// and a quoted subcommand after it.
const LUA_FIRST_ARGUMENT =
  /^\s*\(\s*(?:(?<quote>["'])(?<literal>[A-Za-z]+)\k<quote>\s*|(?<expression>[^\s,)][^,)]*)?)(?:,\s*(?<subquote>["'])(?<subcommand>[A-Za-z-]+)\k<subquote>)?/u;

/**
 * The commands the Lua in a file calls through `redis.call`, `redis.pcall`
 * or a local alias of either. A call whose command is not a literal must be
 * declared in DYNAMIC_LUA_COMMANDS, and a reference to `redis.call` that is
 * neither a call nor an alias fails.
 */
export const luaCommands = (
  label: string,
  text: string,
  // Aliases an including script defines for the included one.
  inheritedAliases: readonly string[] = [],
): string[] => {
  const definitions = [...text.matchAll(LUA_ALIAS)];
  // Where each alias definition names its alias and redis.call.
  const definitionStarts = new Set(
    definitions.flatMap((match) => [
      match.index + match[0].indexOf(match[1] ?? "", "local".length),
      match.index + match[0].lastIndexOf("redis"),
    ]),
  );
  const aliases = [
    ...new Set([
      ...inheritedAliases,
      ...definitions.map(([, alias]) => alias ?? ""),
    ]),
  ];
  // A call through an alias this text does not define, or through an
  // indexed `redis[...]`, names a command this scan cannot read.
  if (/\bredis\s*\[/u.test(text)) {
    panic(`${label}: Lua indexes redis; call redis.call with a literal`);
  }
  if (!aliases.includes("rcall") && /(?<![\w.])rcall\s*\(/u.test(text)) {
    panic(
      `${label}: Lua calls rcall without defining it as redis.call or redis.pcall`,
    );
  }
  const references = [
    ...text.matchAll(LUA_CALL),
    ...aliases.flatMap((alias) => [
      ...text.matchAll(new RegExp(`(?<![\\w.])${alias}\\b`, "gu")),
    ]),
  ].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  const commands: string[] = [];
  for (const { start, end } of references) {
    if (definitionStarts.has(start)) {
      continue;
    }
    const argument = LUA_FIRST_ARGUMENT.exec(text.slice(end));
    if (argument === null) {
      panic(
        `${label}: redis.call or an alias of it is used other than by a call`,
      );
    }
    const { literal, expression, subcommand } = argument.groups ?? {};
    if (literal !== undefined) {
      if (!isValkeyCommand(literal)) {
        panic(`${label}: Lua calls "${literal}", which is not a command`);
      }
      commands.push(commandName(literal, subcommand));
      continue;
    }
    const key = `${label}:${(expression ?? "").trim()}`;
    if (!Object.hasOwn(DYNAMIC_LUA_COMMANDS, key)) {
      panic(`${key}: a Lua call's command is not a literal; declare it`);
    }
    usedDeclarations.add(key);
    commands.push(
      ...(DYNAMIC_LUA_COMMANDS[key] ?? []).map((name) => commandName(name)),
    );
  }
  return commands;
};

// --- Repository modules -------------------------------------------------

// Every command `send` takes. A command value can only be one of these
// literals, so each one a module's code holds counts, wherever the call
// tuple is built or forwarded.
const SEND_COMMANDS: ReadonlySet<string> = new Set(VALKEY_COMMANDS);

const SEND_METHODS = new Set(["send", "sendCommand"]);

// The methods coordination clients keep, each sending its own command.
const DIRECT_METHODS: Readonly<Record<string, string>> = VALKEY_CLIENT_METHODS;

/**
 * Sends on a raw client whose command is not a literal at the call: the
 * commands each can send, and why. A raw client takes any string, so such a
 * send missing here fails. (Coordination clients take only the listed
 * literals, which count where the code writes them.)
 */
export const DYNAMIC_SENDS: Readonly<
  Record<string, { commands: readonly string[]; reason: string }>
> = {
  "apps/api/src/lib/document-processing-queue.ts": {
    commands: ["EVAL"],
    reason: "the repair cursor writer's sender takes only EVAL",
  },
  "apps/api/src/lib/push/push-delivery-worker.ts": {
    commands: [],
    reason: "sends push alerts to the push service, not to Valkey",
  },
  "apps/api/src/lib/push/timer-activity-worker.ts": {
    commands: [],
    reason: "sends push alerts to the push service, not to Valkey",
  },
  "apps/collab/src/redis-client.ts": {
    commands: [],
    reason:
      "forwards the commands ioredis builds for the client's own methods and for the Redis extension",
  },
  "apps/collab/src/server.ts": {
    commands: [],
    reason: "sends to a WebSocket peer, not to Valkey",
  },
};

/**
 * The values that hand a module a raw client, on which any command method
 * can be called: the client classes, and the factories that build one for a
 * library that owns its own commands.
 */
const RAW_CLIENT_SOURCES: readonly {
  specifier: RegExp;
  names: ReadonlySet<string> | "any";
  client: "bun" | "ioredis";
}[] = [
  { specifier: /^bun$/u, names: new Set(["RedisClient"]), client: "bun" },
  {
    specifier: /(?:^|\/)redis-client$/u,
    names: new Set(["createBullMqConnection"]),
    client: "bun",
  },
  { specifier: /^ioredis$/u, names: "any", client: "ioredis" },
  {
    specifier: /^@hocuspocus\/extension-redis$/u,
    names: "any",
    client: "ioredis",
  },
  {
    specifier: /(?:^|\/)redis-client$/u,
    names: new Set(["createCollabRedisClient"]),
    client: "ioredis",
  },
];

const stringValue = (node: Node | undefined): string | undefined =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;

/**
 * Whether a method call's receiver can be a client. A `super` call is an
 * override passing on its callers' call, which is counted where the caller
 * makes it; a capitalized receiver is a global, namespace or class, such as
 * `Reflect.set` or `Map.get`.
 */
const mayBeClient = (object: Node): boolean =>
  object.type !== "Super" &&
  !(object.type === "Identifier" && /^[A-Z]/u.test(object.name));

/** The name a call calls: a function's, or a non-computed method's. */
const calledName = (callee: Node): string | undefined => {
  if (callee.type === "Identifier") {
    return callee.name;
  }
  return callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier"
    ? callee.property.name
    : undefined;
};

/** A subcommand: the next literal argument, or an args array's first. */
const subcommandOf = (node: Node | undefined): string | undefined =>
  node?.type === "ArrayExpression"
    ? stringValue(node.elements.at(0) ?? undefined)
    : stringValue(node);

/** Whether a call passes as many arguments as the command needs. */
const takesArguments = (command: string, count: number): boolean =>
  Math.abs(COMMAND_TABLE[command.toLowerCase()]?.arity ?? 1) - 1 <= count;

// What a module imports from BullMQ that runs a queue, rather than only
// building a client for one.
const BULLMQ_CLIENT_ONLY = new Set([
  "BunRedisRawClient",
  "createBunRedisClient",
]);

export type ModuleCommands = {
  commands: string[];
  /** The raw client the module can reach, if any. */
  client: "bun" | "ioredis" | undefined;
  /** Whether it runs BullMQ queues or workers, or the Redis extension. */
  bullMq: boolean;
  hocuspocus: boolean;
  /** Raw sends of a run-time command that DYNAMIC_SENDS does not declare. */
  undeclaredSends: number;
};

type ModuleImports = Pick<ModuleCommands, "bullMq" | "client" | "hocuspocus">;

const moduleImports = (
  staticImports: ReturnType<typeof parseSource>["module"]["staticImports"],
): ModuleImports => {
  const facts: ModuleImports = {
    bullMq: false,
    client: undefined,
    hocuspocus: false,
  };
  for (const { moduleRequest, entries } of staticImports) {
    const specifier = moduleRequest.value;
    const values = entries
      .filter(({ isType }) => !isType)
      .map(({ importName }) => importName.name ?? "default");
    if (specifier === "@hocuspocus/extension-redis" && values.length > 0) {
      facts.hocuspocus = true;
    }
    if (
      specifier === "bullmq" &&
      values.some((name) => !BULLMQ_CLIENT_ONLY.has(name))
    ) {
      facts.bullMq = true;
    }
    for (const source of RAW_CLIENT_SOURCES) {
      if (
        source.specifier.test(specifier) &&
        values.some((name) => source.names === "any" || source.names.has(name))
      ) {
        facts.client = source.client;
      }
    }
  }
  return facts;
};

/**
 * The commands one repository module sends, by its source: every listed
 * command literal it holds, the direct client methods it calls, the Lua in
 * its strings, and, where it reaches a raw client, any command method it
 * calls and any literal it sends.
 */
export const moduleCommands = (
  file: string,
  source: string,
): ModuleCommands => {
  const parsed = parseSource(file, source.replace(/^#![^\n]*/u, ""));
  const facts = moduleImports(parsed.module.staticImports);
  const imported = new Set(
    parsed.module.staticImports.flatMap(({ entries }) =>
      entries.map(({ localName }) => localName.value),
    ),
  );
  const commands: string[] = [];
  let undeclaredSends = 0;
  const rawSend = (node: Node & { type: "CallExpression" }) => {
    const name = stringValue(node.arguments.at(0));
    if (name !== undefined && isValkeyCommand(name)) {
      commands.push(commandName(name, subcommandOf(node.arguments.at(1))));
    } else if (name === undefined && facts.client !== undefined) {
      if (Object.hasOwn(DYNAMIC_SENDS, file)) {
        usedDeclarations.add(file);
        commands.push(
          ...(DYNAMIC_SENDS[file]?.commands ?? []).map((each) =>
            commandName(each),
          ),
        );
      } else {
        undeclaredSends += 1;
      }
    }
  };
  walk(parsed.program, (node) => {
    // Lua sits in string and template literals. An interpolation stays in
    // the text as a marker no command matches, so a command it supplies
    // fails as dynamic.
    const text =
      node.type === "TemplateLiteral"
        ? node.quasis.map(({ value }) => value.raw).join("(interpolation)")
        : stringValue(node);
    if (text !== undefined && LUA_SUSPECT.test(text)) {
      commands.push(...luaCommands(file, text));
    }
    if (text !== undefined && SEND_COMMANDS.has(text)) {
      commands.push(text);
    }
    if (node.type === "NewExpression") {
      // ioredis `new Command("info", [...])`.
      const name = stringValue(node.arguments.at(0));
      if (
        node.callee.type === "Identifier" &&
        node.callee.name === "Command" &&
        name !== undefined &&
        isValkeyCommand(name)
      ) {
        commands.push(commandName(name, subcommandOf(node.arguments.at(1))));
      }
      return;
    }
    if (node.type !== "CallExpression") {
      return;
    }
    const { callee } = node;
    const method = calledName(callee);
    if (method === undefined) {
      return;
    }
    if (SEND_METHODS.has(method)) {
      rawSend(node);
      return;
    }
    if (callee.type !== "MemberExpression" || !mayBeClient(callee.object)) {
      return;
    }
    const direct = DIRECT_METHODS[method];
    if (Object.hasOwn(DIRECT_METHODS, method) && direct !== undefined) {
      commands.push(direct);
    } else if (
      facts.client !== undefined &&
      isValkeyCommand(method) &&
      takesArguments(method, node.arguments.length) &&
      // An imported module value, such as a logger or a schema library, is
      // not the client the module builds.
      !(callee.object.type === "Identifier" && imported.has(callee.object.name))
    ) {
      // A module that reaches a raw client can call any of its methods.
      commands.push(commandName(method, subcommandOf(node.arguments.at(0))));
    }
  });
  return { commands, undeclaredSends, ...facts };
};

// --- Client libraries ---------------------------------------------------

/**
 * What each client sends when it connects, before any command of the code
 * that holds it. Bun's client is native, so its handshake is declared: HELLO
 * with credentials, AUTH where HELLO is refused, SELECT for a database index.
 * The ioredis handshake is read from its connect handler and ready check.
 */
const BUN_CLIENT_HANDSHAKE = ["AUTH", "HELLO", "SELECT"] as const;

const libraryFile = (dir: string, file: string) =>
  readFileSync(path.join(dir, file), "utf-8");

/** Methods a file calls on the receivers a predicate accepts. */
const memberCalls = (
  file: string,
  source: string,
  receiver: (object: Node) => boolean,
): { method: string; args: readonly Node[] }[] => {
  const calls: { method: string; args: readonly Node[] }[] = [];
  walk(parseSource(file, source).program, (node) => {
    if (
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property.type === "Identifier" &&
      receiver(node.callee.object)
    ) {
      calls.push({ method: node.callee.property.name, args: node.arguments });
    }
  });
  return calls;
};

const isNamed = (node: Node, names: ReadonlySet<string>) =>
  (node.type === "Identifier" && names.has(node.name)) ||
  node.type === "ThisExpression";

const commandsOfCalls = (
  calls: { method: string; args: readonly Node[] }[],
): string[] =>
  calls
    .filter(({ method }) => isValkeyCommand(method))
    .map(({ method, args }) => commandName(method, subcommandOf(args.at(0))));

/** ioredis's connect handshake and ready check. */
export const ioredisHandshake = (): string[] =>
  commandsOfCalls([
    ...memberCalls(
      "event_handler.js",
      libraryFile(IOREDIS_DIR, "built/redis/event_handler.js"),
      (object) => isNamed(object, new Set(["self"])),
    ).filter(({ method }) =>
      ["auth", "client", "hello", "select"].includes(method),
    ),
    ...memberCalls(
      "Redis.js",
      libraryFile(IOREDIS_DIR, "built/Redis.js"),
      (object) => object.type === "ThisExpression",
    ).filter(({ method }) => method === "info"),
  ]);

/** The commands ioredis sends to run a script: EVALSHA, then EVAL. */
const ioredisScriptCommands = (): string[] => {
  const names: string[] = [];
  walk(
    parseSource("Script.js", libraryFile(IOREDIS_DIR, "built/Script.js"))
      .program,
    (node) => {
      const name = stringValue(node);
      if (name !== undefined && (name === "eval" || name === "evalsha")) {
        names.push(commandName(name));
      }
    },
  );
  return names;
};

/**
 * The Hocuspocus Redis extension: the commands it calls on its publisher
 * and subscriber, and its Redlock locks, whose Lua ioredis runs as a script.
 */
export const hocuspocusRedisCommands = (): string[] => {
  const extension = libraryFile(
    HOCUSPOCUS_REDIS_DIR,
    "dist/hocuspocus-redis.esm.js",
  );
  const onClient = (object: Node) =>
    object.type === "MemberExpression" &&
    object.object.type === "ThisExpression" &&
    object.property.type === "Identifier" &&
    ["pub", "sub"].includes(object.property.name);
  const redlock = libraryFile(REDLOCK_DIR, "build/index.js");
  return [
    ...commandsOfCalls(memberCalls("extension.js", extension, onClient)),
    ...luaCommands(
      "redlock:build/scripts.js",
      libraryFile(REDLOCK_DIR, "build/scripts.js"),
    ),
    ...ioredisScriptCommands(),
    ...commandsOfCalls(
      memberCalls("redlock.js", redlock, (object) =>
        isNamed(object, new Set(["client"])),
      ),
    ),
  ];
};

// --- BullMQ -------------------------------------------------------------

const BULLMQ_ESM = path.join(BULLMQ_DIR, "dist/esm");
// BullMQ's other client adapters; the API runs it on Bun's.
const OTHER_BULLMQ_ADAPTERS = new Set([
  "classes/ioredis-client.js",
  "classes/node-redis-client.js",
  "classes/valkey-glide-client.js",
]);
const BULLMQ_BUN_ADAPTER = "classes/bun-redis-client.js";

const jsFiles = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf-8" })
    .filter((file) => file.endsWith(".js"))
    .toSorted(compareCodeUnit);

/**
 * The adapter's methods with the commands each sends and whether it takes
 * arguments: a call without any cannot be one that needs them.
 */
const bunAdapterMethods = () => {
  const methods = new Map<string, { commands: string[]; params: number }>();
  walk(
    parseSource(
      BULLMQ_BUN_ADAPTER,
      readFileSync(path.join(BULLMQ_ESM, BULLMQ_BUN_ADAPTER), "utf-8"),
    ).program,
    (node) => {
      if (
        node.type !== "MethodDefinition" ||
        node.key.type !== "Identifier" ||
        node.value.type !== "FunctionExpression"
      ) {
        return;
      }
      const commands: string[] = [];
      walk(node.value, (inner) => {
        if (
          inner.type === "CallExpression" &&
          inner.callee.type === "MemberExpression" &&
          !inner.callee.computed &&
          inner.callee.property.type === "Identifier" &&
          ["addCommand", "send", "sendCommand"].includes(
            inner.callee.property.name,
          )
        ) {
          const name = stringValue(inner.arguments.at(0));
          if (name !== undefined) {
            commands.push(
              commandName(name, subcommandOf(inner.arguments.at(1))),
            );
          }
        }
      });
      const known = methods.get(node.key.name);
      methods.set(node.key.name, {
        commands: [...(known?.commands ?? []), ...commands],
        params: Math.max(known?.params ?? 0, node.value.params.length),
      });
    },
  );
  return methods;
};

/**
 * BullMQ's commands on Bun's client: every adapter method BullMQ calls, with
 * the commands that method sends, and every command its Lua scripts call.
 */
export const bullMqCommands = (): string[] => {
  const methods = bunAdapterMethods();
  const commands: string[] = [];
  for (const file of jsFiles(BULLMQ_ESM)) {
    if (OTHER_BULLMQ_ADAPTERS.has(file)) {
      continue;
    }
    const source = readFileSync(path.join(BULLMQ_ESM, file), "utf-8");
    for (const { method, args } of memberCalls(
      file,
      source,
      (object) =>
        !(object.type === "Identifier" && /^[A-Z]/u.test(object.name)),
    )) {
      const adapterMethod = methods.get(method);
      if (
        adapterMethod !== undefined &&
        (args.length > 0 || adapterMethod.params === 0)
      ) {
        commands.push(...adapterMethod.commands);
      }
    }
  }
  const lua = path.join(BULLMQ_ESM, "commands");
  const scripts = readdirSync(lua, { recursive: true, encoding: "utf-8" })
    .filter((name) => name.endsWith(".lua"))
    .toSorted(compareCodeUnit)
    .map((file) => ({
      label: `bullmq:commands/${file}`,
      text: readFileSync(path.join(lua, file), "utf-8"),
    }));
  // A script's includes call through the alias the script defines.
  const aliases = [
    ...new Set(
      scripts.flatMap(({ text }) =>
        [...text.matchAll(LUA_ALIAS)].map(([, alias]) => alias ?? ""),
      ),
    ),
  ];
  for (const { label, text } of scripts) {
    commands.push(...luaCommands(label, text, aliases));
  }
  return commands;
};

// --- Identities ---------------------------------------------------------

const SOURCE_FILE = /\.[cm]?tsx?$/u;

const NO_COMMANDS: ModuleCommands = {
  commands: [],
  client: undefined,
  undeclaredSends: 0,
  bullMq: false,
  hocuspocus: false,
};

/**
 * The commands of every identity, from its entrypoints' closures. Fails on
 * a raw send DYNAMIC_SENDS does not declare and on a declaration no call
 * uses.
 */
export const identityCommands = (
  // Any graph that holds every identity entrypoint.
  graph: Pick<
    ReturnType<typeof buildImportGraph>,
    "closure"
  > = buildImportGraph(ROOT, Object.values(IDENTITY_ENTRYPOINTS).flat()),
): Record<ValkeyIdentity, string[]> => {
  const perModule = new Map<string, ModuleCommands>();
  const analyze = (file: string) => {
    let result = perModule.get(file);
    if (result === undefined) {
      result = SOURCE_FILE.test(file)
        ? moduleCommands(file, readFileSync(path.join(ROOT, file), "utf-8"))
        : NO_COMMANDS;
      perModule.set(file, result);
    }
    return result;
  };
  let bullMq: string[] | undefined;
  let hocuspocus: string[] | undefined;
  let ioredis: string[] | undefined;
  const undeclared = new Set<string>();
  const commandsOf = (starts: readonly string[]): string[] => {
    const found: string[] = [];
    for (const file of new Set(
      starts.flatMap((start) => [...graph.closure(start)]),
    )) {
      const result = analyze(file);
      found.push(...result.commands);
      if (result.undeclaredSends > 0) {
        undeclared.add(`${file}: ${result.undeclaredSends}`);
      }
      if (result.client === "bun") {
        found.push(...BUN_CLIENT_HANDSHAKE);
      }
      if (result.client === "ioredis") {
        ioredis ??= ioredisHandshake();
        found.push(...ioredis);
      }
      if (result.bullMq) {
        bullMq ??= bullMqCommands();
        found.push(...bullMq);
      }
      if (result.hocuspocus) {
        hocuspocus ??= hocuspocusRedisCommands();
        found.push(...hocuspocus);
      }
    }
    return [...new Set(found)].toSorted(compareCodeUnit);
  };
  const commands: Record<ValkeyIdentity, string[]> = {
    api: commandsOf(IDENTITY_ENTRYPOINTS.api),
    collaboration: commandsOf(IDENTITY_ENTRYPOINTS.collaboration),
    "document-processing": commandsOf(
      IDENTITY_ENTRYPOINTS["document-processing"],
    ),
    "plane-worker": commandsOf(IDENTITY_ENTRYPOINTS["plane-worker"]),
  };
  if (undeclared.size > 0) {
    panic(
      `Raw sends whose command is not a literal, missing from DYNAMIC_SENDS in scripts/valkey-commands.ts: ${[...undeclared].toSorted(compareCodeUnit).join(", ")}`,
    );
  }
  bullMq ??= bullMqCommands();
  const stale = [
    ...Object.keys(DYNAMIC_SENDS),
    ...Object.keys(DYNAMIC_LUA_COMMANDS),
  ].filter((key) => !usedDeclarations.has(key));
  if (stale.length > 0) {
    panic(
      `Declarations in scripts/valkey-commands.ts that no call uses any more; remove them: ${stale.join(", ")}`,
    );
  }
  return commands;
};
