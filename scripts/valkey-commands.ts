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
import { pushEach } from "@stll/collections";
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

/**
 * The declaration entries one scan has used. identityCommands passes its own
 * to every read it makes and fails on an entry it never added; a read called
 * on its own records into a set nobody checks.
 */
type UsedDeclarations = Set<string>;

const LUA_CALL = /\bredis\s*\.\s*p?call\b/gu;
// Text that may be Lua calling Valkey: `redis.` or `redis[`, or the `rcall`
// alias scripts conventionally define.
const LUA_SUSPECT = /\bredis\s*[.[]|\brcall\b/u;
const LUA_ALIAS =
  /\blocal\s+([A-Za-z_]\w*)\s*=\s*redis\s*\.\s*p?call\b(?!\s*\()/gu;
// The command argument, a quoted name or anything up to the next separator,
// and a quoted subcommand after it. A quoted name is the whole argument only
// where a separator follows it; anything else, such as `"GET" .. "RANGE"`,
// is an expression. A subcommand that is not a whole argument is left out,
// which grants the container command with every subcommand.
const LUA_FIRST_ARGUMENT =
  /^\s*\(\s*(?:(?<quote>["'])(?<literal>[A-Za-z]+)\k<quote>\s*(?=[,)])|(?<expression>[^\s,)][^,)]*)?)(?:,\s*(?<subquote>["'])(?<subcommand>[A-Za-z-]+)\k<subquote>\s*(?=[,)]))?/u;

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
  used: UsedDeclarations = new Set(),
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
    used.add(key);
    pushEach(
      commands,
      (DYNAMIC_LUA_COMMANDS[key] ?? []).map((name) => commandName(name)),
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
 * commands each can send, and why, keyed by `<file>: <callee>` (see
 * calleeText), with how many call sites in the file send through the
 * callee. A raw client takes any string, so such a send missing here fails,
 * and so does another send in the same file, through a different callee or
 * through a declared one at a site the count does not cover. (Coordination
 * clients take only the listed literals, which count where the code writes
 * them.)
 */
export const DYNAMIC_SENDS: Readonly<
  Record<string, { commands: readonly string[]; sites: number; reason: string }>
> = {
  "apps/api/src/lib/document-processing-queue.ts: (await reconciliationRedis.ready()).send":
    {
      commands: ["EVAL"],
      sites: 1,
      reason: "the repair cursor writer's sender takes only EVAL",
    },
  "apps/api/src/lib/document-processing-queue.ts: sendCommand": {
    commands: ["EVAL"],
    sites: 1,
    reason:
      "the repair cursor writer takes its sender as an option, whose type takes only EVAL",
  },
  "apps/api/src/lib/push/push-delivery-worker.ts: client.send": {
    commands: [],
    sites: 1,
    reason: "sends a push alert through the APNs client",
  },
  "apps/api/src/lib/push/push-delivery-worker.ts: deps.send": {
    commands: [],
    sites: 1,
    reason: "sends a push alert through the injected push sender",
  },
  "apps/api/src/lib/push/timer-activity-worker.ts: deps.send": {
    commands: [],
    sites: 1,
    reason: "sends a push alert through the injected push sender",
  },
  "apps/collab/src/redis-client.ts: super.sendCommand": {
    commands: [],
    sites: 3,
    reason:
      "forwards the commands ioredis builds for the client's own methods and for the Redis extension",
  },
  "apps/collab/src/server.ts: peer.send": {
    commands: [],
    sites: 1,
    reason: "sends to a WebSocket peer, not to Valkey",
  },
};

/** Code with whitespace kept only where it separates two words. */
const compactCode = (code: string): string =>
  code.replace(/\s+/gu, " ").replace(/ ?([^\w$ ]) ?/gu, "$1");

/**
 * A callee as the declarations key it: its source, compacted outside its
 * literals so formatting cannot change the key, and verbatim inside them,
 * so two different strings never share one.
 */
const calleeText = (code: string, callee: Node): string => {
  const literals: { start: number; end: number }[] = [];
  walk(callee, (node) => {
    if (node.type === "Literal" || node.type === "TemplateElement") {
      literals.push({ start: node.start, end: node.end });
      return "skip-children";
    }
    return "visit-children";
  });
  let text = "";
  let from = callee.start;
  for (const { start, end } of literals) {
    text += `${compactCode(code.slice(from, start))}${code.slice(start, end)}`;
    from = end;
  }
  return `${text}${compactCode(code.slice(from, callee.end))}`.trim();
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

/** A string the code spells out: a literal, or a template with no substitution. */
const literalString = (node: Node | undefined): string | undefined =>
  node?.type === "TemplateLiteral" && node.expressions.length === 0
    ? (node.quasis.at(0)?.value.cooked ?? undefined)
    : stringValue(node);

/** A property's name where the code spells it: `a.name`, `a["name"]`. */
const staticName = (computed: boolean, key: Node): string | undefined => {
  if (!computed && key.type === "Identifier") {
    return key.name;
  }
  return literalString(key);
};

/**
 * Whether a method call's receiver can be a client. A `super` call is an
 * override passing on its callers' call, which is counted where the caller
 * makes it; a capitalized receiver is a global, namespace or class, such as
 * `Reflect.set` or `Map.get`.
 */
const mayBeClient = (object: Node): boolean =>
  object.type !== "Super" &&
  !(object.type === "Identifier" && /^[A-Z]/u.test(object.name));

/**
 * The name a call calls: a function's, or a method's the code spells out,
 * `client.incr` or `client["incr"]`.
 */
const calledName = (callee: Node): string | undefined => {
  if (callee.type === "Identifier") {
    return callee.name;
  }
  return callee.type === "MemberExpression"
    ? staticName(callee.computed, callee.property)
    : undefined;
};

// Built-in classes that keep `get`, `set`, `append` or `keys` methods of
// their own. A binding only ever made by one of them is not a client.
const NON_CLIENT_CLASSES: ReadonlySet<string> = new Set([
  "FormData",
  "Headers",
  "Map",
  "Set",
  "URLSearchParams",
  "WeakMap",
  "WeakSet",
]);

/** The names a binding pattern binds: `a`, `{ a, b: [c] }`, `...d`. */
const patternNames = (pattern: Node | null | undefined): string[] => {
  if (pattern?.type === "Identifier") {
    return [pattern.name];
  }
  if (pattern?.type === "ObjectPattern") {
    return pattern.properties.flatMap((property) =>
      patternNames(
        property.type === "RestElement" ? property.argument : property.value,
      ),
    );
  }
  if (pattern?.type === "ArrayPattern") {
    return pattern.elements.flatMap((element) => patternNames(element));
  }
  if (pattern?.type === "AssignmentPattern") {
    return patternNames(pattern.left);
  }
  if (pattern?.type === "RestElement") {
    return patternNames(pattern.argument);
  }
  if (pattern?.type === "TSParameterProperty") {
    return patternNames(pattern.parameter);
  }
  // Any other node binds no name.
  return [];
};

/**
 * Every name a module declares, with each declaration's value: the
 * initializer of a `const name = ...`, or null for any other declaration, a
 * parameter, `let`, destructuring, function, class, import or catch binding
 * included, whose value the module does not spell out.
 */
type Declarations = ReadonlyMap<string, readonly (Node | null)[]>;

const declarationsOf = (program: Node): Declarations => {
  const declarations = new Map<string, (Node | null)[]>();
  const declare = (name: string, init: Node | null) => {
    declarations.set(name, [...(declarations.get(name) ?? []), init]);
  };
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (node.type === "VariableDeclarator") {
      const init =
        node.id.type === "Identifier" &&
        parent?.type === "VariableDeclaration" &&
        parent.kind === "const"
          ? (unwrapExpression(node.init) ?? null)
          : null;
      for (const name of patternNames(node.id)) {
        declare(name, init);
      }
    } else if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      for (const name of [
        ...patternNames(node.id),
        ...node.params.flatMap((param) => patternNames(param)),
      ]) {
        declare(name, null);
      }
    } else if (
      node.type === "ClassDeclaration" ||
      node.type === "ClassExpression" ||
      node.type === "TSEnumDeclaration" ||
      node.type === "TSImportEqualsDeclaration"
    ) {
      for (const name of patternNames(node.id)) {
        declare(name, null);
      }
    } else if (node.type === "CatchClause") {
      for (const name of patternNames(node.param)) {
        declare(name, null);
      }
    } else if (
      node.type === "ImportSpecifier" ||
      node.type === "ImportDefaultSpecifier" ||
      node.type === "ImportNamespaceSpecifier"
    ) {
      declare(node.local.name, null);
    }
  });
  return declarations;
};

/**
 * The names every declaration of which in the module is a `const` whose
 * value `made` accepts. A name declared any other way anywhere in the
 * module may hold anything.
 */
const constsMadeBy = (
  declarations: Declarations,
  made: (init: Node) => boolean,
): ReadonlySet<string> =>
  new Set(
    [...declarations]
      .filter(([, inits]) => inits.every((init) => init !== null && made(init)))
      .map(([name]) => name),
  );

/**
 * The bindings a module declares only as `const name = new Map()` or
 * another built-in of NON_CLIENT_CLASSES, which no code can make a client,
 * where the module declares or imports nothing named like the class.
 */
const nonClientBindings = (declarations: Declarations): ReadonlySet<string> =>
  // A class the module declares or imports under a built-in's name is not
  // the built-in.
  [...NON_CLIENT_CLASSES].some((name) => declarations.has(name))
    ? new Set()
    : constsMadeBy(
        declarations,
        (init) =>
          init.type === "NewExpression" &&
          init.callee.type === "Identifier" &&
          NON_CLIENT_CLASSES.has(init.callee.name),
      );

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

/**
 * Reads of a property named like a command, kept in a module that reaches
 * a raw client and used where the scan cannot tell the value from a method
 * (passed on, say), that hold data, keyed by `<file>: <read>` (see
 * calleeText), with how many such reads in the file the key covers. Any
 * other such read counts as handing the method on, and a count that
 * differs fails.
 */
export const DATA_READS: Readonly<
  Record<string, { sites: number; reason: string }>
> = {
  "apps/api/src/handlers/data-exports/data-export-worker.ts: requester?.role": {
    sites: 1,
    reason: "the requester's member role, read from a membership row",
  },
  "apps/api/src/handlers/reports/report-export-queue.ts: current.role": {
    sites: 2,
    reason: "the exporting member's role, read from a membership row",
  },
};

/**
 * Calls whose method is computed, in a process that reaches BullMQ or in a
 * module that reaches a raw client, keyed by `<file>: <callee>` (see
 * calleeText), with why the method cannot be a BullMQ or client method that
 * sends a command. Any other such call fails, since the method it may call
 * is unknown.
 */
export const COMPUTED_CALLS: Readonly<Record<string, string>> = {
  "apps/api/scripts/seed-export-review.ts: copy.statements[fieldSuffix]":
    "a function in the export review copy",
  "apps/api/src/handlers/case-law/decisions/coverage.ts: attempts.publisherReads[sourceId]":
    "a publisher read record, whose binding shares its name with a called function",
  "apps/api/src/handlers/case-law/decisions/list.ts: DECISION_DATE_DIRECTIONS[walkOptions.sort]":
    "a date ordering from its table",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-plan.ts: logger[level]":
    "a logger level",
  "apps/api/src/handlers/chat/turns/adopt.ts: logger[ADOPTION_SKIP_LEVEL[reason]]":
    "a logger level",
  "apps/api/src/handlers/desktop-registry/request.ts: authorization[body.type]":
    "an authorization check from its table",
  "apps/api/src/handlers/chat/local-run-chunks.ts: [CHAT_LOCAL_RUN_MODEL_METADATA_KEY]:reportedModel":
    "chunk metadata, whose binding shares its name with a called function",
  "apps/api/src/handlers/organization-settings/feature-enrolments/unenrol.ts: FEATURE_TURNED_OFF[featureId]":
    "what follows a turned-off feature, from its table",
  "apps/api/src/handlers/outbound-actions/confirm.ts: executors[action.kind]":
    "an outbound action executor from its table",
  "apps/api/src/lib/templates/configure-field-input.ts: atDefault[property]":
    "a default-value check from its table",
  "apps/api/src/lib/document-processing-queue.ts: runners[name]":
    "a reconciliation phase runner from its table",
  "apps/api/src/lib/redis-client.ts: Reflect.get(target,key,target)":
    "the classified client's proxy hands each property its caller reads on to the client, whose calls count where the caller makes them",
  "apps/api/src/lib/workflow-queue.ts: executionPlan[level]":
    "a level's batches from the workflow execution plan",
  "apps/api/src/mcp/compat-tools.ts: LEGAL_FILE_READERS[doc.format.kind]":
    "a legal file reader from its table",
  "apps/api/src/mcp/document-file-upload.ts: CAPABILITY_TOOL_HANDLERS[MCP_CAPABILITY_EXECUTORS.write]":
    "a capability tool handler from its table",
  "apps/api/src/mcp/stella-tools.ts: readers[format.kind]":
    "a legal file reader from its table",
  "apps/collab/src/server.ts: state[CANONICAL_YJS_AWARENESS_FIELD]":
    "a peer's awareness state field",
  "packages/case-law-ingestion-core/src/shared-text-rule-identity.ts: conditions[rule]":
    "a shared text rule condition from its table",
  'packages/case-law-parsers/src/courtlistener/select.ts: COURTLISTENER_HTML_PARSERS[format==="plain_text"?"html":format]':
    "an opinion text parser from its table",
  "packages/errors/src/query-error.ts: console[method]": "a console method",
};

// What a table literal a module defines can hold: its own functions.
const TABLE_TYPES = new Set(["ArrayExpression", "ObjectExpression"]);

/**
 * An expression that holds the value of the one inside it: parentheses, an
 * optional chain, or a type assertion, which only the type checker reads.
 */
type Wrapper = Extract<
  Node,
  {
    type:
      | "ChainExpression"
      | "ParenthesizedExpression"
      | "TSAsExpression"
      | "TSInstantiationExpression"
      | "TSNonNullExpression"
      | "TSSatisfiesExpression"
      | "TSTypeAssertion";
  }
>;

const WRAPPER_TYPES: ReadonlySet<string> = new Set<Wrapper["type"]>([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

const isWrapper = (node: Node | null | undefined): node is Wrapper =>
  node !== null && node !== undefined && WRAPPER_TYPES.has(node.type);

const unwrapExpression = (node: Node | null | undefined): Node | undefined => {
  let current = node ?? undefined;
  while (isWrapper(current)) {
    current = current.expression;
  }
  return current;
};

/**
 * What code does with a value it reads, such as a method: calls it, with
 * the arguments where the code spells them out; only inspects or replaces
 * it; or keeps or passes it on, to be called anywhere.
 */
type ValueUse =
  | { kind: "call"; args: readonly Node[] | undefined }
  | { kind: "data" }
  | { kind: "value" };

const FUNCTION_METHODS: ReadonlySet<string> = new Set([
  "apply",
  "bind",
  "call",
]);

// Parents that only inspect a value: an operator, a conditional's test, a
// sequence's discarded expression, or a statement that discards it. A
// conditional's branch and a sequence's last value pass it on first.
const DATA_PARENTS: ReadonlySet<string> = new Set([
  "BinaryExpression",
  "ConditionalExpression",
  "ExpressionStatement",
  "SequenceExpression",
  "UnaryExpression",
  "UpdateExpression",
]);

/** The arguments `.apply(self, [a, b])` passes, where they are spelled out. */
const appliedArguments = (
  array: Node | undefined,
): readonly Node[] | undefined => {
  const value = unwrapExpression(array);
  if (value?.type !== "ArrayExpression") {
    return undefined;
  }
  const { elements } = value;
  // A hole or a spread passes arguments the code does not spell out.
  return elements.every(
    (element) => element !== null && element.type !== "SpreadElement",
  )
    ? elements
    : undefined;
};

const isReflectCall = (node: Node, method: string): boolean =>
  node.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  node.callee.object.type === "Identifier" &&
  node.callee.object.name === "Reflect" &&
  staticName(node.callee.computed, node.callee.property) === method;

/**
 * How the code uses the value `node` reads, given its ancestors (nearest
 * last): through any wrapper, a call of it or of its `.call`, `.apply` or
 * `.bind`, or `Reflect.apply` of it, is a call; a write, a property read,
 * an operator or a test only inspects it; anything else keeps it.
 */
const valueUse = (
  node: Node,
  ancestors: readonly Node[],
  // Whether a computed property's call may be the value's own `.call`,
  // where the value is a method this scan reads.
  computedMayCall = false,
): ValueUse => {
  let value = node;
  let depth = ancestors.length - 1;
  let parent = ancestors[depth];
  while (isWrapper(parent) && parent.expression === value) {
    value = parent;
    depth -= 1;
    parent = ancestors[depth];
  }
  return parent === undefined
    ? { kind: "value" }
    : parentUse({
        value,
        parent,
        ancestors: ancestors.slice(0, depth),
        computedMayCall,
      });
};

/** How `parent` uses `value`, one of its children, given its ancestors. */
const parentUse = ({
  value,
  parent,
  ancestors: outer,
  computedMayCall,
}: {
  value: Node;
  parent: Node;
  ancestors: readonly Node[];
  computedMayCall: boolean;
}): ValueUse => {
  if (parent.type === "CallExpression") {
    if (parent.callee === value) {
      return { kind: "call", args: parent.arguments };
    }
    return isReflectCall(parent, "apply") && parent.arguments.at(0) === value
      ? { kind: "call", args: appliedArguments(parent.arguments.at(2)) }
      : { kind: "value" };
  }
  if (parent.type === "MemberExpression") {
    return parent.object === value
      ? propertyUse(parent, outer, computedMayCall)
      : { kind: "data" };
  }
  if (
    parent.type === "LogicalExpression" ||
    (parent.type === "ConditionalExpression" && parent.test !== value) ||
    (parent.type === "SequenceExpression" &&
      parent.expressions.at(-1) === value)
  ) {
    return valueUse(parent, outer, computedMayCall);
  }
  if (parent.type === "AssignmentExpression") {
    return parent.left === value ? { kind: "data" } : { kind: "value" };
  }
  if (
    (parent.type === "Property" ||
      parent.type === "PropertyDefinition" ||
      parent.type === "MethodDefinition") &&
    parent.computed &&
    parent.key === value
  ) {
    // A computed key only becomes a property name.
    return { kind: "data" };
  }
  if (parent.type === "TemplateLiteral") {
    // A tag receives the expressions themselves.
    return outer.at(-1)?.type === "TaggedTemplateExpression"
      ? { kind: "value" }
      : { kind: "data" };
  }
  if (
    parent.type === "DoWhileStatement" ||
    parent.type === "IfStatement" ||
    parent.type === "WhileStatement"
  ) {
    return parent.test === value ? { kind: "data" } : { kind: "value" };
  }
  return DATA_PARENTS.has(parent.type) ? { kind: "data" } : { kind: "value" };
};

/**
 * The arguments a function bound by `.bind(thisArg, ...bound)` is called
 * with, given the bind call's arguments and its ancestors: the bound ones,
 * then those of a direct call of the bound function. Undefined where the
 * bound function is not called on the spot, or the `thisArg` is spread.
 */
const boundArguments = (
  bindArgs: readonly Node[] | undefined,
  ancestors: readonly Node[],
): readonly Node[] | undefined => {
  if (bindArgs === undefined || bindArgs.at(0)?.type === "SpreadElement") {
    return undefined;
  }
  const at = ancestors.findLastIndex(
    (ancestor) =>
      ancestor.type === "CallExpression" && ancestor.arguments === bindArgs,
  );
  const later =
    at === -1
      ? undefined
      : valueUse(
          ancestors[at] ?? panic("No bind call"),
          ancestors.slice(0, at),
        );
  // A bound function kept for later may get any further arguments.
  return later?.kind === "call" && later.args !== undefined
    ? [...bindArgs.slice(1), ...later.args]
    : undefined;
};

/**
 * How the code uses a value through a property it reads off it: its
 * `.call`, `.apply` or `.bind` called is a call of it; any other property
 * only inspects it, unless `computedMayCall` and a computed one is called.
 */
const propertyUse = (
  member: Node & { type: "MemberExpression" },
  ancestors: readonly Node[],
  computedMayCall: boolean,
): ValueUse => {
  const method = staticName(member.computed, member.property);
  if (method === undefined && member.computed && computedMayCall) {
    // A computed name may be `call`, `apply` or `bind`.
    return valueUse(member, ancestors, computedMayCall).kind === "call"
      ? { kind: "call", args: undefined }
      : { kind: "data" };
  }
  if (method === undefined || !FUNCTION_METHODS.has(method)) {
    return { kind: "data" };
  }
  const use = valueUse(member, ancestors, computedMayCall);
  if (use.kind !== "call") {
    return { kind: "call", args: undefined };
  }
  if (method === "bind") {
    return { kind: "call", args: boundArguments(use.args, ancestors) };
  }
  return {
    kind: "call",
    args:
      method === "call"
        ? use.args?.slice(1)
        : appliedArguments(use.args?.at(1)),
  };
};

// The nodes a `let` or `const` is visible in, and those a `var` or a
// parameter is.
const BLOCK_SCOPES: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "BlockStatement",
  "CatchClause",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "FunctionDeclaration",
  "FunctionExpression",
  "Program",
  "StaticBlock",
  "SwitchStatement",
]);
const FUNCTION_SCOPES: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
  "Program",
]);

// What only declares or types a name, never reading its value.
const TYPE_ONLY: ReadonlySet<string> = new Set([
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSTypeAnnotation",
]);

const PATTERN_PARTS: ReadonlySet<string> = new Set([
  "ArrayPattern",
  "AssignmentPattern",
  "ObjectPattern",
  "Property",
  "RestElement",
]);

const isFunctionLike = (
  node: Node | undefined,
): node is Extract<
  Node,
  {
    type:
      "ArrowFunctionExpression" | "FunctionDeclaration" | "FunctionExpression";
  }
> =>
  node?.type === "ArrowFunctionExpression" ||
  node?.type === "FunctionDeclaration" ||
  node?.type === "FunctionExpression";

// Parents whose identifier never reads a binding: a pattern's names, a
// label, an import's names.
const NON_READING_PARENTS: ReadonlySet<string> = new Set([
  "ArrayPattern",
  "BreakStatement",
  "ContinueStatement",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
  "ImportSpecifier",
  "LabeledStatement",
  "RestElement",
]);

/**
 * Whether an identifier reads the binding it names, rather than declaring
 * it, naming a property or a type, or labelling a statement.
 */
const readsBinding = (node: Node, ancestors: readonly Node[]): boolean => {
  const parent = ancestors.at(-1);
  if (parent === undefined) {
    return false;
  }
  if (isWrapper(parent)) {
    return true;
  }
  if (parent.type === "MemberExpression") {
    return parent.object === node || parent.computed;
  }
  if (parent.type === "Property") {
    // `{ name }` passes the binding on; a pattern's names declare.
    return parent.computed && parent.key === node
      ? true
      : ancestors.at(-2)?.type !== "ObjectPattern" && parent.value === node;
  }
  if (parent.type === "ClassDeclaration" || parent.type === "ClassExpression") {
    return parent.superClass === node;
  }
  if (parent.type === "VariableDeclarator") {
    return parent.init === node;
  }
  if (parent.type === "AssignmentPattern") {
    return parent.right === node;
  }
  if (
    parent.type === "MethodDefinition" ||
    parent.type === "PropertyDefinition"
  ) {
    // A field's value, or a computed key, reads the binding.
    return parent.computed && parent.key === node
      ? true
      : parent.type === "PropertyDefinition" && parent.value === node;
  }
  if (isFunctionLike(parent)) {
    return parent.body === node;
  }
  return !NON_READING_PARENTS.has(parent.type) && !parent.type.startsWith("TS");
};

/**
 * Whether any read of a binding in its scope may use its value as a
 * function: anything but a data use (a property read, a comparison, an
 * operator, a test, a template). A binding of the same name declared
 * inside the scope counts with it, which only adds uses.
 */
const bindingMayBeFunction = (name: string, scope: Node): boolean => {
  let mayBe = false;
  walk(scope, (node, ancestors) => {
    if (mayBe || TYPE_ONLY.has(node.type)) {
      return "skip-children";
    }
    if (
      node.type === "Identifier" &&
      node.name === name &&
      readsBinding(node, ancestors) &&
      valueUse(node, ancestors, true).kind !== "data"
    ) {
      mayBe = true;
    }
    return "visit-children";
  });
  return mayBe;
};

/**
 * Whether a declarator, given its ancestors, declares an exported binding,
 * which other modules may call.
 */
const isExported = (ancestors: readonly Node[]): boolean =>
  ancestors.at(-2)?.type === "ExportNamedDeclaration";

/** The scope a declarator's binding is visible in, given its ancestors. */
const declaratorScope = (ancestors: readonly Node[]): Node | undefined => {
  const declaration = ancestors.at(-1);
  const scopes =
    declaration?.type === "VariableDeclaration" && declaration.kind === "var"
      ? FUNCTION_SCOPES
      : BLOCK_SCOPES;
  return ancestors.findLast((ancestor) => scopes.has(ancestor.type));
};

/**
 * Whether a value read at `node` may be used as a function: unless it only
 * initializes a binding every read of which is a data use, it may.
 */
const readMayBeFunction = (node: Node, ancestors: readonly Node[]): boolean => {
  let value = node;
  let depth = ancestors.length - 1;
  let parent = ancestors[depth];
  while (isWrapper(parent) && parent.expression === value) {
    value = parent;
    depth -= 1;
    parent = ancestors[depth];
  }
  if (
    parent?.type !== "VariableDeclarator" ||
    parent.init !== value ||
    parent.id.type !== "Identifier" ||
    isExported(ancestors.slice(0, depth))
  ) {
    return true;
  }
  const scope = declaratorScope(ancestors.slice(0, depth));
  return scope === undefined || bindingMayBeFunction(parent.id.name, scope);
};

/**
 * Whether the binding a destructuring pattern's property declares, given
 * the property's ancestors, may be used as a function. A pattern that
 * assigns to bindings declared elsewhere, or a property destructured
 * further, may.
 */
const destructuredMayBeFunction = (
  property: Node & { type: "Property" },
  ancestors: readonly Node[],
): boolean => {
  const binding = patternBinding(property.value);
  let child: Node = property;
  let depth = ancestors.length - 1;
  for (
    let ancestor = ancestors[depth];
    ancestor !== undefined && PATTERN_PARTS.has(ancestor.type);
    ancestor = ancestors[depth]
  ) {
    child = ancestor;
    depth -= 1;
  }
  const owner = ancestors[depth];
  let scope: Node | undefined;
  if (
    owner?.type === "VariableDeclarator" &&
    owner.id === child &&
    !isExported(ancestors.slice(0, depth))
  ) {
    scope = declaratorScope(ancestors.slice(0, depth));
  } else if (
    isFunctionLike(owner) &&
    owner.params.some((param) => param === child)
  ) {
    scope = owner;
  } else if (owner?.type === "CatchClause" && owner.param === child) {
    scope = owner;
  }
  return (
    binding === undefined ||
    scope === undefined ||
    bindingMayBeFunction(binding, scope)
  );
};

const isSymbolKey = (node: Node): boolean =>
  node.type === "MemberExpression" &&
  node.object.type === "Identifier" &&
  node.object.name === "Symbol";

/**
 * Whether a computed key can name no method: a symbol, which BullMQ's and
 * the clients' string-named methods never have, or a number.
 */
const namesNoMethod = (key: Node): boolean =>
  isSymbolKey(key) || (key.type === "Literal" && typeof key.value === "number");

/** A property read by a computed key: `object[key]`, or `{ [key]: x }`. */
type ComputedRead = { node: Node; object: Node | undefined; key: Node };

/** The read a binding keeps if its value is a computed property. */
const computedReadOf = (init: Node | undefined): ComputedRead | undefined => {
  const value =
    init?.type === "LogicalExpression" ? unwrapExpression(init.left) : init;
  return value?.type === "MemberExpression" &&
    value.computed &&
    literalString(value.property) === undefined &&
    !namesNoMethod(value.property)
    ? { node: value, object: value.object, key: value.property }
    : undefined;
};

/**
 * The computed read a `Reflect.get(object, key)` call makes, other than by
 * a spelled-out or numeric key; a spread argument may hold any object and
 * key.
 */
const reflectGetRead = (node: Node): ComputedRead | undefined => {
  if (node.type !== "CallExpression" || !isReflectCall(node, "get")) {
    return undefined;
  }
  const [object, key] = node.arguments;
  if (object === undefined) {
    return undefined;
  }
  if (object.type === "SpreadElement" || key?.type === "SpreadElement") {
    return { node, object: undefined, key: key ?? object };
  }
  return key !== undefined &&
    literalString(key) === undefined &&
    !namesNoMethod(key)
    ? { node, object, key }
    : undefined;
};

/**
 * The method `Reflect.get(object, "name")` reads with a spelled-out name,
 * which reads it like `object.name`, if any.
 */
const reflectGetMethod = (
  node: Node,
): { method: string; object: Node } | undefined => {
  if (node.type !== "CallExpression" || !isReflectCall(node, "get")) {
    return undefined;
  }
  const [object, key] = node.arguments;
  const method =
    key === undefined || key.type === "SpreadElement"
      ? undefined
      : literalString(key);
  return method === undefined ||
    object === undefined ||
    object.type === "SpreadElement"
    ? undefined
    : { method, object };
};

/** The name a destructured value binds: `{ [key]: name = fallback }`. */
const patternBinding = (value: Node): string | undefined => {
  const target = value.type === "AssignmentPattern" ? value.left : value;
  return target.type === "Identifier" ? target.name : undefined;
};

/** Whether a value is a new symbol: `Symbol()` or `Symbol.for()`. Other
 *  members, such as `Symbol.keyFor`, return strings. */
const isSymbolCall = (init: Node | undefined): boolean =>
  init?.type === "CallExpression" &&
  (init.callee.type === "Identifier"
    ? init.callee.name === "Symbol"
    : isSymbolKey(init.callee) &&
      init.callee.type === "MemberExpression" &&
      staticName(init.callee.computed, init.callee.property) === "for");

/**
 * The value a destructuring pattern reads its properties from, where the
 * code spells it out: `const { a } = value` or `({ a } = value)`. A pattern
 * nested in another, or a parameter's, takes a value the code does not name.
 */
const patternSource = (
  pattern: Node,
  parent: Node | undefined,
): Node | undefined => {
  if (parent?.type === "VariableDeclarator" && parent.id === pattern) {
    return unwrapExpression(parent.init);
  }
  return parent?.type === "AssignmentExpression" && parent.left === pattern
    ? unwrapExpression(parent.right)
    : undefined;
};

/** What a module's own code tells about the receivers it reads methods off. */
type Receivers = {
  /** Whether the module reaches a raw client, whose every method may send. */
  rawClient: boolean;
  /** Whether a value may hold a raw client. */
  mayHold: (object: Node) => boolean;
  declarations: Declarations;
};

/**
 * The method names a module calls, reads or destructures, and the
 * properties it reads by a computed key and then calls, at the read (past
 * any wrapper, or by `.call`, `.apply`, `.bind` or `Reflect.apply`) or
 * through a binding it reads or destructures it into, other than with a
 * symbol or from a table literal the module defines. A binding counts as
 * called when the module calls any binding of that name. In a module that
 * reaches a raw client, a computed read off a value that may hold one
 * counts however the code uses it, since it may be called anywhere.
 */
const methodReferences = (
  program: Node,
  receivers: Receivers,
): { names: string[]; computed: Node[] } => {
  const names = new Set<string>();
  // Tables and symbols only where every declaration of the name is one.
  const tables = constsMadeBy(receivers.declarations, (init) =>
    TABLE_TYPES.has(init.type),
  );
  // Symbols the module creates; BullMQ's methods have string names.
  // A module that declares its own `Symbol` makes none this way.
  const symbols = receivers.declarations.has("Symbol")
    ? new Set<string>()
    : constsMadeBy(receivers.declarations, isSymbolCall);
  const reads: ComputedRead[] = [];
  // Computed reads a binding keeps, by the binding's name.
  const bound = new Map<string, ComputedRead>();
  const calledNames = new Set<string>();
  const mayHoldClient = (object: Node | undefined) =>
    receivers.rawClient && (object === undefined || receivers.mayHold(object));
  // A computed read counts where it is called, or kept off a possible client.
  const counts = (use: ValueUse["kind"], object: Node | undefined) =>
    use === "call" || (use === "value" && mayHoldClient(object));
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
      const read = computedReadOf(unwrapExpression(node.init));
      if (read !== undefined) {
        bound.set(node.id.name, read);
      }
    }
    if (node.type === "Property" && parent?.type === "ObjectPattern") {
      const key = staticName(node.computed, node.key);
      const binding = patternBinding(node.value);
      if (key !== undefined) {
        names.add(key);
      } else if (
        node.computed &&
        node.key.type !== "Literal" &&
        !isSymbolKey(node.key)
      ) {
        const source = patternSource(parent, ancestors.at(-2));
        // The source is kept, so a table the module defines stays exempt.
        const read = { node, object: source, key: node.key };
        if (mayHoldClient(source)) {
          reads.push(read);
        } else if (binding !== undefined) {
          bound.set(binding, read);
        }
      }
    }
    if (
      node.type === "Identifier" &&
      valueUse(node, ancestors).kind === "call"
    ) {
      calledNames.add(node.name);
    }
    const reflectedName = reflectGetMethod(node)?.method;
    if (reflectedName !== undefined) {
      names.add(reflectedName);
    }
    const reflected = reflectGetRead(node);
    if (
      reflected !== undefined &&
      counts(valueUse(node, ancestors).kind, reflected.object)
    ) {
      reads.push(reflected);
    }
    if (node.type !== "MemberExpression") {
      return;
    }
    const name = staticName(node.computed, node.property);
    if (name !== undefined) {
      names.add(name);
    } else if (
      node.computed &&
      !namesNoMethod(node.property) &&
      counts(valueUse(node, ancestors).kind, node.object)
    ) {
      reads.push({ node, object: node.object, key: node.property });
    }
  });
  for (const [name, read] of bound) {
    if (calledNames.has(name)) {
      reads.push(read);
    }
  }
  return {
    names: [...names],
    computed: reads
      .filter(
        ({ object, key }) =>
          !(object?.type === "Identifier" && tables.has(object.name)) &&
          !(key.type === "Identifier" && symbols.has(key.name)),
      )
      .map(({ node }) => node),
  };
};

export type ModuleCommands = {
  commands: string[];
  /** The raw client the module can reach, if any. */
  client: "bun" | "ioredis" | undefined;
  /** What it imports from BullMQ to run queues or workers. */
  bullMq: string[];
  /** Whether it runs the Redis extension. */
  hocuspocus: boolean;
  /** Every method name it calls, reads or destructures. */
  methodNames: string[];
  /**
   * Calls whose method is computed, as `<file>: <callee>`, other than on a
   * table the module defines.
   */
  computedCalls: string[];
  /**
   * Raw sends of a run-time command that DYNAMIC_SENDS does not declare, as
   * `<file>: <callee>`.
   */
  undeclaredSends: string[];
  /**
   * DATA_READS keys the module reads a different number of times than
   * declared, with both counts.
   */
  miscountedDataReads: string[];
};

type ModuleImports = Pick<ModuleCommands, "bullMq" | "client" | "hocuspocus">;

const moduleImports = (
  staticImports: ReturnType<typeof parseSource>["module"]["staticImports"],
): ModuleImports => {
  const facts: ModuleImports = {
    bullMq: [],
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
    if (specifier === "bullmq") {
      pushEach(
        facts.bullMq,
        values.filter((name) => !BULLMQ_CLIENT_ONLY.has(name)),
      );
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
const topLevelCommand = (name: string) => commandName(name);

export const moduleCommands = (
  file: string,
  source: string,
  used: UsedDeclarations = new Set(),
): ModuleCommands => {
  const code = source.replace(/^#![^\n]*/u, "");
  const parsed = parseSource(file, code);
  const facts = moduleImports(parsed.module.staticImports);
  const imported = new Set(
    parsed.module.staticImports.flatMap(({ entries }) =>
      entries.map(({ localName }) => localName.value),
    ),
  );
  const declarations = declarationsOf(parsed.program);
  const nonClients = nonClientBindings(declarations);
  // An imported module value, such as a logger or a schema library, is not
  // the client the module builds, where nothing else in the module, such as
  // a parameter, takes its name; neither is a binding only ever made as a
  // Map, Headers or another such built-in.
  const mayHold = (object: Node) =>
    mayBeClient(object) &&
    !(
      object.type === "Identifier" &&
      ((imported.has(object.name) &&
        declarations.get(object.name)?.length === 1) ||
        nonClients.has(object.name))
    );
  const methods = methodReferences(parsed.program, {
    rawClient: facts.client !== undefined,
    mayHold,
    declarations,
  });
  const computedCalls = methods.computed
    .map((callee) => `${file}: ${calleeText(code, callee)}`)
    .filter((key) => {
      if (Object.hasOwn(COMPUTED_CALLS, key)) {
        used.add(key);
        return false;
      }
      return true;
    });
  const commands: string[] = [];
  const undeclaredSends: string[] = [];
  // Declared run-time sends, by key, with how many call sites use each.
  const declaredSites = new Map<string, number>();
  const rawSend = (args: readonly Node[] | undefined, site: Node) => {
    const name = stringValue(args?.at(0));
    if (name !== undefined && isValkeyCommand(name)) {
      commands.push(commandName(name, subcommandOf(args?.at(1))));
    } else if (name === undefined && facts.client !== undefined) {
      const key = `${file}: ${calleeText(code, site)}`;
      const declared = Object.hasOwn(DYNAMIC_SENDS, key)
        ? DYNAMIC_SENDS[key]
        : undefined;
      if (declared === undefined) {
        undeclaredSends.push(key);
      } else {
        used.add(key);
        declaredSites.set(key, (declaredSites.get(key) ?? 0) + 1);
        pushEach(commands, declared.commands.map(topLevelCommand));
      }
    }
  };
  // Declared data reads, by key, with how many kept reads each covered.
  const dataReadSites = new Map<string, number>();
  /** Whether DATA_READS declares the kept read at `site` data. */
  const isDataRead = (site: Node): boolean => {
    const key = `${file}: ${calleeText(code, site)}`;
    if (!Object.hasOwn(DATA_READS, key)) {
      return false;
    }
    used.add(key);
    dataReadSites.set(key, (dataReadSites.get(key) ?? 0) + 1);
    return true;
  };
  /**
   * A method read off `object` (undefined where the code does not name the
   * value), at `site`. A call sends with the arguments it spells out; a
   * method kept or passed on may be called with any, unless `mayBeFunction`
   * finds every use of the kept value a data use.
   */
  const methodRead = ({
    method,
    object,
    site,
    use,
    mayBeFunction,
  }: {
    method: string;
    object: Node | undefined;
    site: Node;
    use: ValueUse;
    mayBeFunction: () => boolean;
  }) => {
    if (use.kind === "data") {
      return;
    }
    const args = use.kind === "call" ? use.args : undefined;
    const send = SEND_METHODS.has(method);
    const direct =
      !send &&
      (object === undefined || mayBeClient(object)) &&
      Object.hasOwn(DIRECT_METHODS, method)
        ? DIRECT_METHODS[method]
        : undefined;
    // A module that reaches a raw client can call any of its methods.
    const raw =
      facts.client !== undefined &&
      isValkeyCommand(method) &&
      (args === undefined || takesArguments(method, args.length)) &&
      (object === undefined || mayHold(object));
    if (
      (!send && direct === undefined && !raw) ||
      (use.kind === "value" && (!mayBeFunction() || isDataRead(site)))
    ) {
      return;
    }
    if (send) {
      rawSend(args, site);
    } else if (direct !== undefined) {
      commands.push(direct);
    } else {
      commands.push(commandName(method, subcommandOf(args?.at(0))));
    }
  };
  walk(parsed.program, (node, ancestors) => {
    // Lua sits in string and template literals. An interpolation stays in
    // the text as a marker no command matches, so a command it supplies
    // fails as dynamic.
    const text =
      node.type === "TemplateLiteral"
        ? node.quasis.map(({ value }) => value.raw).join("(interpolation)")
        : stringValue(node);
    if (text !== undefined && LUA_SUSPECT.test(text)) {
      pushEach(commands, luaCommands(file, text, [], used));
    }
    if (text !== undefined && SEND_COMMANDS.has(text)) {
      commands.push(text);
    }
    const parent = ancestors.at(-1);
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
    } else if (node.type === "Identifier" && SEND_METHODS.has(node.name)) {
      // A send function the module holds, called by its own name.
      const use = valueUse(node, ancestors, true);
      if (use.kind === "call") {
        rawSend(use.args, node);
      }
    } else if (node.type === "CallExpression") {
      const reflected = reflectGetMethod(node);
      if (reflected !== undefined) {
        methodRead({
          ...reflected,
          site: node,
          use: valueUse(node, ancestors, true),
          mayBeFunction: () => readMayBeFunction(node, ancestors),
        });
      }
    } else if (node.type === "MemberExpression") {
      const method = staticName(node.computed, node.property);
      if (method !== undefined) {
        methodRead({
          method,
          object: node.object,
          site: node,
          use: valueUse(node, ancestors, true),
          mayBeFunction: () => readMayBeFunction(node, ancestors),
        });
      }
    } else if (node.type === "Property" && parent?.type === "ObjectPattern") {
      // `const { incr } = client` reads the method to call it later.
      const method = staticName(node.computed, node.key);
      const object = patternSource(parent, ancestors.at(-2));
      if (method !== undefined) {
        methodRead({
          method,
          object,
          site: node.key,
          use: { kind: "value" },
          mayBeFunction: () => destructuredMayBeFunction(node, ancestors),
        });
      }
    }
  });
  for (const [key, sites] of declaredSites) {
    const declared = Object.hasOwn(DYNAMIC_SENDS, key)
      ? DYNAMIC_SENDS[key]?.sites
      : undefined;
    if (sites !== declared) {
      undeclaredSends.push(
        `${key} (${sites} call sites; DYNAMIC_SENDS declares ${declared ?? 0})`,
      );
    }
  }
  const miscountedDataReads = [...dataReadSites].flatMap(([key, sites]) => {
    const declared = Object.hasOwn(DATA_READS, key)
      ? DATA_READS[key]?.sites
      : undefined;
    return sites === declared
      ? []
      : [`${key} (${sites} reads; DATA_READS declares ${declared ?? 0})`];
  });
  return {
    commands,
    undeclaredSends,
    miscountedDataReads,
    methodNames: methods.names,
    computedCalls,
    ...facts,
  };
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
const BULLMQ_LUA = path.join(BULLMQ_ESM, "commands");
// BullMQ's other client adapters; the API runs it on Bun's.
const OTHER_BULLMQ_ADAPTERS = new Set([
  "classes/ioredis-client.js",
  "classes/node-redis-client.js",
  "classes/valkey-glide-client.js",
]);
const BULLMQ_BUN_ADAPTER = "classes/bun-redis-client.js";

/**
 * What a BullMQ class runs on its own once a process holds one, past its
 * constructor: a worker's loop (taking a job, locking it, finishing or
 * failing it, the delayed and stalled checks) and closing.
 */
const BULLMQ_LIFECYCLE: Readonly<Record<string, readonly string[]>> = {
  Job: ["extendLock", "moveToCompleted", "moveToDelayed", "moveToFailed"],
  Queue: ["waitUntilReady", "close"],
  Worker: [
    "waitUntilReady",
    "run",
    "mainLoop",
    "getNextJob",
    "moveToActive",
    "extendJobLocks",
    "processJob",
    "handleCompleted",
    "handleFailed",
    "delay",
    "startStalledCheckTimer",
    "moveStalledJobsToWait",
    "close",
  ],
};

/**
 * The BullMQ objects a process holds without importing their class: each
 * class, the imported classes that hand it out, and how.
 */
const BULLMQ_HANDED_OUT: Readonly<
  Record<string, { from: readonly string[]; how: string }>
> = {
  Job: {
    from: ["Queue", "Worker"],
    how: "a worker passes each job to its processor, and a queue returns the jobs it adds or reads",
  },
};

/**
 * Calls inside BullMQ whose method is computed, by their source, with why
 * none reaches Valkey. Any other computed call fails.
 */
const BULLMQ_COMPUTED_CALLS: Readonly<Record<string, string>> = {
  "Backoffs.builtinStrategies[backoff.type]":
    "picks a built-in backoff formula, which only computes a delay",
};

/**
 * BullMQ functions outside the adapter that forward a message they are
 * given, by `<file>:<function>`, with where it goes. A message object
 * written at the call needs no entry.
 */
const BULLMQ_MESSAGE_SENDS: Readonly<Record<string, string>> = {
  "classes/child.js:send": "passes a message to a sandboxed child process",
};

/**
 * Reads of a property named like an adapter method that hold data, by
 * `<file>: <expression>`. Any other read of such a name counts as handing
 * the adapter method on to be called.
 */
const BULLMQ_DATA_READS: Readonly<Record<string, string>> = {
  "classes/queue-base.js: this.backend.keys": "a queue's key names",
  "classes/redis-queue-backend.js: this.queue.keys": "a queue's key names",
  "classes/redis-connection.js: finalScripts[property].keys":
    "how many keys a script takes",
};

type BullMqFunction = {
  file: string;
  name: string;
  node: Node;
  params: number;
  // The class that defines it, if it is a method.
  owner: string | undefined;
  // Whether reading the property runs it.
  getter: boolean;
};

/**
 * How code reaches a method by its name: a call with arguments, one
 * without, a read of the property, or a read that holds data, never an
 * adapter method: a class's read of its own property outside the adapter,
 * or a read BULLMQ_DATA_READS declares.
 */
type MethodReach = "arguments" | "data-read" | "no-arguments" | "read";

type BullMqClass = {
  name: string;
  superClass: string | undefined;
  construct: BullMqFunction | undefined;
  methods: ReadonlySet<string>;
};

type BullMqGraph = {
  methods: ReadonlyMap<string, readonly BullMqFunction[]>;
  functions: ReadonlyMap<string, readonly BullMqFunction[]>;
  classes: ReadonlyMap<string, BullMqClass>;
  // Each file's imported bindings, local name to the name its module exports.
  imports: ReadonlyMap<string, ReadonlyMap<string, string>>;
  // Each file's relative imports, as files.
  dependencies: ReadonlyMap<string, readonly string[]>;
  // The file that defines each name BullMQ exports.
  exports: ReadonlyMap<string, string>;
  // Each file's dynamic `import()` and `require()` specifiers; undefined
  // where the specifier is not a literal.
  dynamicImports: ReadonlyMap<string, readonly (string | undefined)[]>;
  // Each file's source and syntax tree.
  sources: ReadonlyMap<string, string>;
  programs: ReadonlyMap<string, Node>;
};

const EXPORTED_NAME =
  /^export (?:async )?(?:class|const|function|let) (?<name>[$A-Z_a-z][\w$]*)/gmu;

type FunctionNode = Extract<
  Node,
  {
    type:
      "ArrowFunctionExpression" | "FunctionDeclaration" | "FunctionExpression";
  }
>;

const isFunctionNode = (node: Node | null | undefined): node is FunctionNode =>
  node?.type === "FunctionExpression" ||
  node?.type === "ArrowFunctionExpression" ||
  node?.type === "FunctionDeclaration";

const functionParams = (node: Node): number =>
  isFunctionNode(node) ? node.params.length : 0;

const enclosingClass = (ancestors: readonly Node[]): string | undefined => {
  const owner = ancestors.findLast(
    (ancestor) =>
      ancestor.type === "ClassDeclaration" ||
      ancestor.type === "ClassExpression",
  );
  return owner !== undefined &&
    (owner.type === "ClassDeclaration" || owner.type === "ClassExpression")
    ? owner.id?.name
    : undefined;
};

const append = <T>(map: Map<string, T[]>, key: string, value: T) => {
  map.set(key, [...(map.get(key) ?? []), value]);
};

/** A relative specifier as the file it names. */
const resolveBullMqFile = (
  all: ReadonlyMap<string, string>,
  file: string,
  specifier: string,
): string => {
  const target = path.posix.join(path.posix.dirname(file), specifier);
  return (
    [`${target}.js`, `${target}/index.js`, target].find((candidate) =>
      all.has(candidate),
    ) ?? panic(`BullMQ ${file} imports ${specifier}, which it lacks`)
  );
};

/** A file's `import()` and `require()` specifiers, undefined if computed. */
const dynamicImportsOf = (program: Node): (string | undefined)[] => {
  const specifiers: (string | undefined)[] = [];
  walk(program, (node) => {
    if (node.type === "ImportExpression") {
      specifiers.push(stringValue(node.source));
    }
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "require"
    ) {
      specifiers.push(stringValue(node.arguments.at(0)));
    }
  });
  return specifiers;
};

/** Every BullMQ module, by its path under dist/esm. */
const bullMqSources = (): ReadonlyMap<string, string> =>
  new Map(
    readdirSync(BULLMQ_ESM, { recursive: true, encoding: "utf-8" })
      .filter((file) => file.endsWith(".js"))
      .toSorted(compareCodeUnit)
      .map((file) => [
        file,
        readFileSync(path.join(BULLMQ_ESM, file), "utf-8"),
      ]),
  );

/** BullMQ's classes, methods and functions, from its modules' sources. */
export const bullMqGraph = (all: ReadonlyMap<string, string>): BullMqGraph => {
  const methods = new Map<string, BullMqFunction[]>();
  const functions = new Map<string, BullMqFunction[]>();
  const classes = new Map<string, BullMqClass>();
  const imports = new Map<string, ReadonlyMap<string, string>>();
  const dependencies = new Map<string, readonly string[]>();
  const exports = new Map<string, string>();
  const dynamicImports = new Map<string, readonly (string | undefined)[]>();
  const programs = new Map<string, Node>();
  const files = [...all.keys()].filter((file) => !file.startsWith("scripts/"));
  for (const file of files) {
    const source = all.get(file) ?? "";
    const parsed = parseSource(file, source);
    programs.set(file, parsed.program);
    dynamicImports.set(file, dynamicImportsOf(parsed.program));
    for (const match of source.matchAll(EXPORTED_NAME)) {
      exports.set(match.groups?.["name"] ?? "", file);
    }
    dependencies.set(
      file,
      parsed.module.staticImports
        .map(({ moduleRequest }) => moduleRequest.value)
        .filter((specifier) => specifier.startsWith("."))
        .map((specifier) => resolveBullMqFile(all, file, specifier)),
    );
    imports.set(
      file,
      new Map(
        parsed.module.staticImports.flatMap(({ entries }) =>
          entries.map(({ importName, localName }) => [
            localName.value,
            importName.name ?? localName.value,
          ]),
        ),
      ),
    );
    // The other adapters load, so their module code runs, but no client of
    // theirs exists to call.
    if (OTHER_BULLMQ_ADAPTERS.has(file)) {
      continue;
    }
    walk(parsed.program, (node, ancestors) => {
      if (
        (node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
        node.id !== null
      ) {
        let construct: BullMqFunction | undefined;
        const names = new Set<string>();
        for (const member of node.body.body) {
          if (
            (member.type === "MethodDefinition" ||
              member.type === "PropertyDefinition") &&
            !member.computed &&
            member.key.type === "Identifier"
          ) {
            names.add(member.key.name);
            if (
              member.type === "MethodDefinition" &&
              member.kind === "constructor"
            ) {
              construct = {
                file,
                name: "constructor",
                node: member.value,
                params: member.value.params.length,
                owner: node.id.name,
                getter: false,
              };
            }
          }
        }
        classes.set(node.id.name, {
          name: node.id.name,
          superClass:
            node.superClass?.type === "Identifier"
              ? node.superClass.name
              : undefined,
          construct,
          methods: names,
        });
        return;
      }
      if (
        (node.type === "MethodDefinition" ||
          node.type === "PropertyDefinition") &&
        !node.computed &&
        node.key.type === "Identifier" &&
        !(node.type === "MethodDefinition" && node.kind === "constructor") &&
        isFunctionNode(node.value)
      ) {
        append(methods, node.key.name, {
          file,
          name: node.key.name,
          node: node.value,
          params: functionParams(node.value),
          owner: enclosingClass(ancestors),
          getter: node.type === "MethodDefinition" && node.kind === "get",
        });
        return;
      }
      if (node.type === "FunctionDeclaration" && node.id !== null) {
        append(functions, node.id.name, {
          file,
          name: node.id.name,
          node,
          params: node.params.length,
          owner: enclosingClass(ancestors),
          getter: false,
        });
        return;
      }
      if (
        node.type === "VariableDeclarator" &&
        node.id.type === "Identifier" &&
        isFunctionNode(node.init)
      ) {
        append(functions, node.id.name, {
          file,
          name: node.id.name,
          node: node.init,
          params: functionParams(node.init),
          owner: enclosingClass(ancestors),
          getter: false,
        });
      }
    });
  }
  return {
    methods,
    functions,
    classes,
    imports,
    dependencies,
    exports,
    dynamicImports,
    sources: all,
    programs,
  };
};

let bullMqGraphCache: BullMqGraph | undefined;

const LUA_INCLUDE = /^--- @include "(?<include>[^"]+)"/gmu;

/**
 * The commands a BullMQ script calls, with every script it includes: they
 * call through the alias the including script defines.
 */
const bullMqScriptCommands = (
  name: string,
  used: UsedDeclarations,
): string[] => {
  const matches = readdirSync(BULLMQ_LUA).filter((file) =>
    new RegExp(`^${name}-\\d+\\.lua$`, "u").test(file),
  );
  if (matches.length !== 1) {
    panic(
      `BullMQ runs the script ${name}, which matches ${matches.length} files`,
    );
  }
  const texts = new Map<string, string>();
  const pending = [...matches];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (texts.has(file)) {
      continue;
    }
    const text = readFileSync(path.join(BULLMQ_LUA, file), "utf-8");
    texts.set(file, text);
    for (const match of text.matchAll(LUA_INCLUDE)) {
      pending.push(
        path.posix.join(
          path.posix.dirname(file),
          `${match.groups?.["include"] ?? panic(`BullMQ ${file}: empty include`)}.lua`,
        ),
      );
    }
  }
  const aliases = [...texts.values()].flatMap((text) =>
    [...text.matchAll(LUA_ALIAS)].map(([, alias]) => alias ?? ""),
  );
  return [...texts].flatMap(([file, text]) =>
    luaCommands(`bullmq:commands/${file}`, text, aliases, used),
  );
};

/**
 * Every BullMQ script, read whether or not a process runs it, so that a call
 * this scan cannot read fails and every Lua declaration stays in use.
 */
const checkBullMqScripts = (used: UsedDeclarations) => {
  const scripts = readdirSync(BULLMQ_LUA, {
    recursive: true,
    encoding: "utf-8",
  })
    .filter((name) => name.endsWith(".lua"))
    .toSorted(compareCodeUnit)
    .map((file) => ({
      label: `bullmq:commands/${file}`,
      text: readFileSync(path.join(BULLMQ_LUA, file), "utf-8"),
    }));
  const aliases = [
    ...new Set(
      scripts.flatMap(({ text }) =>
        [...text.matchAll(LUA_ALIAS)].map(([, alias]) => alias ?? ""),
      ),
    ),
  ];
  for (const { label, text } of scripts) {
    luaCommands(label, text, aliases, used);
  }
};

/** The script a `runCommand` call names: `name:version` or a literal name. */
const scriptName = (node: Node | undefined): string | undefined => {
  if (node?.type === "TemplateLiteral") {
    return /^(?<name>\w+):$/u.exec(node.quasis.at(0)?.value.cooked ?? "")
      ?.groups?.["name"];
  }
  return stringValue(node);
};

export type BullMqRoots = {
  /** What the code imports from `bullmq` that runs a queue. */
  imports: ReadonlySet<string>;
  /** Every method name the code calls, reads or destructures. */
  names: ReadonlySet<string>;
};

/** What a reached BullMQ function can reach, and where what it sends goes. */
type BullMqReach = {
  graph: BullMqGraph;
  method: (name: string, reach: MethodReach) => void;
  reference: (file: string, local: string) => void;
  constructed: (name: string) => void;
  script: (name: string) => void;
  command: (name: string) => void;
  // The declarations the reach uses.
  used: UsedDeclarations;
};

/**
 * The files a process loads: what defines each import, the adapter, and
 * what they import. Code elsewhere in BullMQ never runs.
 */
const loadedBullMqFiles = (
  graph: BullMqGraph,
  imports: ReadonlySet<string>,
): ReadonlySet<string> => {
  const loaded = new Set<string>();
  const toLoad = [
    BULLMQ_BUN_ADAPTER,
    ...[...imports].map(
      (name) =>
        graph.exports.get(name) ??
        panic(`bullmq exports no ${name}, which stella imports`),
    ),
  ];
  for (let file = toLoad.pop(); file !== undefined; file = toLoad.pop()) {
    if (loaded.has(file)) {
      continue;
    }
    loaded.add(file);
    pushEach(toLoad, graph.dependencies.get(file) ?? []);
    for (const specifier of graph.dynamicImports.get(file) ?? []) {
      if (specifier === undefined) {
        panic(
          `BullMQ ${file} imports a module whose name is not a literal, so the code it loads is unknown`,
        );
      }
      if (specifier.startsWith(".")) {
        toLoad.push(resolveBullMqFile(graph.sources, file, specifier));
      }
    }
  }
  return loaded;
};

/**
 * Whether an identifier names a property, or the class a declaration
 * defines or extends, rather than a value the code uses. (Constructing a
 * class constructs what it extends.)
 */
const isPropertyName = (node: Node, parent: Node | undefined): boolean =>
  (parent?.type === "MemberExpression" &&
    parent.property === node &&
    !parent.computed) ||
  ((parent?.type === "Property" ||
    parent?.type === "MethodDefinition" ||
    parent?.type === "PropertyDefinition") &&
    parent.key === node &&
    !parent.computed) ||
  ((parent?.type === "ClassDeclaration" ||
    parent?.type === "ClassExpression") &&
    (parent.id === node || parent.superClass === node));

const memberReach = (
  { graph, used }: Pick<BullMqReach, "graph" | "used">,
  fn: BullMqFunction,
  node: Node & { type: "MemberExpression" },
  parent: Node | undefined,
): MethodReach => {
  if (parent?.type === "CallExpression" && parent.callee === node) {
    return parent.arguments.length > 0 ? "arguments" : "no-arguments";
  }
  // Outside the adapter, `this` is never the adapter's client.
  if (node.object.type === "ThisExpression" && fn.file !== BULLMQ_BUN_ADAPTER) {
    return "data-read";
  }
  const key = `${fn.file}: ${calleeText(graph.sources.get(fn.file) ?? "", node)}`;
  if (Object.hasOwn(BULLMQ_DATA_READS, key)) {
    used.add(key);
    return "data-read";
  }
  return "read";
};

/** A method a reached function names through a property. */
const reachBullMqMember = (
  reach: BullMqReach,
  fn: BullMqFunction,
  node: Node & { type: "MemberExpression" },
  parent: Node | undefined,
) => {
  const how = memberReach(reach, fn, node, parent);
  if (!node.computed && node.property.type === "Identifier") {
    // A capitalized receiver is a class or a namespace: one of BullMQ's
    // classes, or a global such as `Object` or `JSON`, whose methods are
    // not BullMQ's.
    const receiver =
      node.object.type === "Identifier" && /^[A-Z]/u.test(node.object.name)
        ? (reach.graph.imports.get(fn.file)?.get(node.object.name) ??
          node.object.name)
        : undefined;
    if (receiver === undefined || reach.graph.classes.has(receiver)) {
      reach.method(node.property.name, how);
    }
    return;
  }
  const literal = literalString(node.property);
  if (literal !== undefined) {
    reach.method(literal, how);
    return;
  }
  const text = calleeText(reach.graph.sources.get(fn.file) ?? "", node);
  if (
    (how === "arguments" || how === "no-arguments") &&
    !Object.hasOwn(BULLMQ_COMPUTED_CALLS, text)
  ) {
    panic(
      `BullMQ ${fn.file}: ${text}(...) calls a computed method; declare what it calls in BULLMQ_COMPUTED_CALLS in scripts/valkey-commands.ts`,
    );
  }
};

/** The scripts a reached function runs and the commands it sends. */
const reachBullMqCall = (
  reach: BullMqReach,
  fn: BullMqFunction,
  node: Node & { type: "CallExpression" },
) => {
  const method = calledName(node.callee);
  const inAdapter = fn.file === BULLMQ_BUN_ADAPTER;
  const notLiteral = () =>
    panic(
      `BullMQ ${fn.file}: ${fn.name} runs a script whose name is not a literal`,
    );
  // execCommand is the queue backend's script runner; its callers name the
  // script, and the adapter forwards a name its caller chose.
  if (method === "execCommand" && fn.name !== "execCommand") {
    reach.script(stringValue(node.arguments.at(1)) ?? notLiteral());
  }
  if (method === "runCommand" && fn.name !== "execCommand" && !inAdapter) {
    reach.script(scriptName(node.arguments.at(0)) ?? notLiteral());
  }
  if (
    method === undefined ||
    !["addCommand", "send", "sendCommand"].includes(method)
  ) {
    return;
  }
  const name = stringValue(node.arguments.at(0));
  if (name !== undefined && isValkeyCommand(name)) {
    reach.command(commandName(name, subcommandOf(node.arguments.at(1))));
  } else if (
    !inAdapter &&
    name === undefined &&
    node.arguments.at(0)?.type !== "ObjectExpression" &&
    !Object.hasOwn(BULLMQ_MESSAGE_SENDS, `${fn.file}:${fn.name}`)
  ) {
    panic(
      `BullMQ ${fn.file}: ${fn.name} sends something other than a literal command or a message object; declare it in BULLMQ_MESSAGE_SENDS in scripts/valkey-commands.ts if it is not a command`,
    );
  }
};

/**
 * What a module's own code skips: declarations, which run only when reached
 * by name, and imports and re-exports, which only load modules.
 */
const isDeclaredOnly = (node: Node): boolean =>
  node.type === "FunctionDeclaration" ||
  node.type === "MethodDefinition" ||
  node.type === "ImportDeclaration" ||
  node.type === "ExportAllDeclaration" ||
  node.type === "ExportSpecifier" ||
  (node.type === "PropertyDefinition" && isFunctionNode(node.value)) ||
  (node.type === "VariableDeclarator" && isFunctionNode(node.init));

/** A method a reached function destructures: `const { name } = object`. */
const reachDestructured = (
  reach: BullMqReach,
  fn: BullMqFunction,
  node: Node & { type: "Property" },
) => {
  const name =
    staticName(node.computed, node.key) ??
    panic(
      `BullMQ ${fn.file}: ${fn.name} destructures a property by a computed name`,
    );
  reach.method(name, "read");
};

/**
 * Everything one reached BullMQ function reaches, or, for a module's own
 * code, what it runs when it loads.
 */
const reachFromBullMqFunction = (
  reach: BullMqReach,
  fn: BullMqFunction,
  moduleLevel = false,
) => {
  walk(fn.node, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (moduleLevel && isDeclaredOnly(node)) {
      return "skip-children";
    }
    if (node.type === "Property" && parent?.type === "ObjectPattern") {
      reachDestructured(reach, fn, node);
    }
    if (
      node.type === "NewExpression" &&
      node.callee.type === "ThisExpression"
    ) {
      reach.constructed(
        fn.owner ?? panic(`BullMQ ${fn.file}: new this outside a class`),
      );
    }
    if (node.type === "Identifier") {
      if (!isPropertyName(node, parent)) {
        reach.reference(fn.file, node.name);
      }
    } else if (node.type === "MemberExpression") {
      reachBullMqMember(reach, fn, node, parent);
    } else if (node.type === "CallExpression") {
      reachBullMqCall(reach, fn, node);
    }
    return "visit-children";
  });
};

/** The methods of a class and of the BullMQ classes it extends. */
const classMethods = (graph: BullMqGraph, name: string): Set<string> => {
  const methods = new Set<string>();
  for (
    let current = graph.classes.get(name);
    current !== undefined;
    current =
      current.superClass === undefined
        ? undefined
        : graph.classes.get(current.superClass)
  ) {
    for (const method of current.methods) {
      methods.add(method);
    }
  }
  return methods;
};

/**
 * The commands BullMQ sends for code that imports `roots.imports` and calls
 * `roots.names`: from the classes it imports, their constructors, what they
 * run on their own, and the methods it calls on them, every method and
 * function BullMQ reaches by name, the adapter commands those send and the
 * scripts they run. A computed call or a script name this cannot read fails.
 */
export const bullMqCommands = (
  roots: BullMqRoots,
  graph: BullMqGraph = (bullMqGraphCache ??= bullMqGraph(bullMqSources())),
  used: UsedDeclarations = new Set(),
): string[] => {
  const loaded = loadedBullMqFiles(graph, roots.imports);
  const commands: string[] = [];
  const scripts = new Set<string>();
  const reachedClasses = new Set<string>();
  // Method names reached, by how: `<name>:<reach>`.
  const reachedMethods = new Set<string>();
  const reachedFunctions = new Set<string>();
  const pending: BullMqFunction[] = [];
  const method = (name: string, how: MethodReach) => {
    if (reachedMethods.has(`${name}:${how}`)) {
      return;
    }
    reachedMethods.add(`${name}:${how}`);
    for (const fn of graph.methods.get(name) ?? []) {
      // Of the adapter's methods, which send commands, a call without
      // arguments cannot be one that needs them, and a read of data only
      // runs an adapter getter. Any other read may hand the method on to be
      // called.
      if (
        fn.file !== BULLMQ_BUN_ADAPTER ||
        fn.getter ||
        how === "arguments" ||
        how === "read" ||
        (how === "no-arguments" && fn.params === 0)
      ) {
        pending.push(fn);
      }
    }
  };
  const constructed = (name: string) => {
    // A class BullMQ extends from elsewhere, such as EventEmitter or Error,
    // ends the chain.
    for (
      let current = graph.classes.get(name);
      current !== undefined && !reachedClasses.has(current.name);
      current =
        current.superClass === undefined
          ? undefined
          : graph.classes.get(current.superClass)
    ) {
      reachedClasses.add(current.name);
      if (current.construct !== undefined) {
        pending.push(current.construct);
      }
    }
    const lifecycle = Object.hasOwn(BULLMQ_LIFECYCLE, name)
      ? (BULLMQ_LIFECYCLE[name] ?? [])
      : [];
    const methods = classMethods(graph, name);
    for (const each of lifecycle) {
      if (!methods.has(each)) {
        panic(`BullMQ's ${name} has no method ${each} any more`);
      }
      method(each, "arguments");
    }
  };
  const reach: BullMqReach = {
    graph,
    method,
    constructed,
    reference: (file, local) => {
      const name = graph.imports.get(file)?.get(local) ?? local;
      if (graph.classes.has(name)) {
        constructed(name);
      }
      if (!reachedFunctions.has(name)) {
        reachedFunctions.add(name);
        pushEach(pending, graph.functions.get(name) ?? []);
      }
    },
    script: (name) => {
      scripts.add(name);
    },
    command: (name) => {
      commands.push(name);
    },
    used,
  };
  for (const name of roots.imports) {
    reach.reference("index.js", name);
  }
  // The code calls methods on what it imports and on what those hand it.
  for (const name of roots.imports) {
    const handed = Object.entries(BULLMQ_HANDED_OUT)
      .filter(([, { from }]) => from.includes(name))
      .map(([each]) => each);
    for (const each of [name, ...handed]) {
      for (const called of classMethods(graph, each)) {
        if (roots.names.has(called)) {
          method(called, "arguments");
        }
      }
    }
  }
  // What each loaded module runs when it loads. (The modules under scripts/
  // only hold Lua, read where a script runs.)
  for (const file of loaded) {
    if (file.startsWith("scripts/")) {
      continue;
    }
    reachFromBullMqFunction(
      reach,
      {
        file,
        name: "(module)",
        node: graph.programs.get(file) ?? panic(`BullMQ lacks ${file}`),
        params: 0,
        owner: undefined,
        getter: false,
      },
      true,
    );
  }
  const done = new Set<Node>();
  for (let fn = pending.pop(); fn !== undefined; fn = pending.pop()) {
    if (!done.has(fn.node) && loaded.has(fn.file)) {
      done.add(fn.node);
      reachFromBullMqFunction(reach, fn);
    }
  }
  for (const script of [...scripts].toSorted(compareCodeUnit)) {
    pushEach(commands, bullMqScriptCommands(script, used));
  }
  return commands;
};

// --- Identities ---------------------------------------------------------

const SOURCE_FILE = /\.[cm]?tsx?$/u;

const NO_COMMANDS: ModuleCommands = {
  commands: [],
  client: undefined,
  undeclaredSends: [],
  miscountedDataReads: [],
  bullMq: [],
  hocuspocus: false,
  methodNames: [],
  computedCalls: [],
};

/**
 * Modules an identity loads that load another module by a computed name,
 * or whose imports the import graph cannot read or resolve, with why the
 * modules they load send no command this scan would miss. The scan reads
 * only the modules the graph follows, so any other such module fails.
 */
export const UNREAD_IMPORTS: Readonly<Record<string, string>> = {};

type IdentityGraph = Pick<
  ReturnType<typeof buildImportGraph>,
  "closure" | "computedImports" | "failed"
>;

/**
 * The modules in the identities' closures that load modules the graph does
 * not follow, as `<file> (<why>)`, other than those UNREAD_IMPORTS declares.
 */
export const unreadImports = (
  graph: IdentityGraph,
  closures: Iterable<ReadonlySet<string>>,
  used: UsedDeclarations = new Set(),
): string[] => {
  const unread = new Set<string>();
  for (const closure of closures) {
    for (const file of closure) {
      const why = [
        ...(graph.computedImports.has(file)
          ? ["imports a module by a computed name"]
          : []),
        ...(graph.failed.has(file)
          ? ["has an import the graph cannot read or resolve"]
          : []),
      ];
      if (why.length === 0) {
        continue;
      }
      if (Object.hasOwn(UNREAD_IMPORTS, file)) {
        used.add(file);
      } else {
        unread.add(`${file} (${why.join("; ")})`);
      }
    }
  }
  return [...unread].toSorted(compareCodeUnit);
};

/**
 * The commands of every identity, from its entrypoints' closures. Fails on
 * a module the closure cannot follow that UNREAD_IMPORTS does not declare,
 * on a raw send DYNAMIC_SENDS does not declare, on a computed call in a
 * process that runs BullMQ or in a module that reaches a raw client that
 * COMPUTED_CALLS does not declare, and on a declaration this run never used.
 */
export const identityCommands = (
  // Any graph that holds every identity entrypoint.
  graph: IdentityGraph = buildImportGraph(
    ROOT,
    Object.values(IDENTITY_ENTRYPOINTS).flat(),
  ),
  // A module's source by its repository path.
  readModule: (file: string) => string = (file) =>
    readFileSync(path.join(ROOT, file), "utf-8"),
): Record<ValkeyIdentity, string[]> => {
  // This run's own record, so no read made elsewhere counts toward it.
  const used: UsedDeclarations = new Set();
  const closureOf = (starts: readonly string[]): ReadonlySet<string> =>
    new Set(starts.flatMap((start) => [...graph.closure(start)]));
  const closures: Record<ValkeyIdentity, ReadonlySet<string>> = {
    api: closureOf(IDENTITY_ENTRYPOINTS.api),
    collaboration: closureOf(IDENTITY_ENTRYPOINTS.collaboration),
    "document-processing": closureOf(
      IDENTITY_ENTRYPOINTS["document-processing"],
    ),
    "plane-worker": closureOf(IDENTITY_ENTRYPOINTS["plane-worker"]),
  };
  const unread = unreadImports(graph, Object.values(closures), used);
  if (unread.length > 0) {
    panic(
      `Modules a Valkey identity loads that load modules this scan cannot follow; import them by a literal name, or declare them in UNREAD_IMPORTS in scripts/valkey-commands.ts: ${unread.join(", ")}`,
    );
  }
  const perModule = new Map<string, ModuleCommands>();
  const analyze = (file: string) => {
    let result = perModule.get(file);
    if (result === undefined) {
      result = SOURCE_FILE.test(file)
        ? moduleCommands(file, readModule(file), used)
        : NO_COMMANDS;
      perModule.set(file, result);
    }
    return result;
  };
  let hocuspocus: string[] | undefined;
  let ioredis: string[] | undefined;
  const undeclared = new Set<string>();
  const miscounted = new Set<string>();
  const computed = new Set<string>();
  const commandsOf = (closure: ReadonlySet<string>): string[] => {
    const found: string[] = [];
    const bullMqImports = new Set<string>();
    const methodNames = new Set<string>();
    const computedCalls: string[] = [];
    for (const file of closure) {
      const result = analyze(file);
      pushEach(found, result.commands);
      for (const send of result.undeclaredSends) {
        undeclared.add(send);
      }
      for (const read of result.miscountedDataReads) {
        miscounted.add(read);
      }
      if (result.client === "bun") {
        found.push(...BUN_CLIENT_HANDSHAKE);
      }
      if (result.client === "ioredis") {
        ioredis ??= ioredisHandshake();
        pushEach(found, ioredis);
      }
      if (result.hocuspocus) {
        hocuspocus ??= hocuspocusRedisCommands();
        pushEach(found, hocuspocus);
      }
      for (const name of result.bullMq) {
        bullMqImports.add(name);
      }
      for (const name of result.methodNames) {
        methodNames.add(name);
      }
      pushEach(computedCalls, result.computedCalls);
      // A module that reaches a raw client may call any of its command
      // methods by a computed name.
      if (result.client !== undefined) {
        for (const call of result.computedCalls) {
          computed.add(call);
        }
      }
    }
    if (bullMqImports.size > 0) {
      for (const call of computedCalls) {
        computed.add(call);
      }
      pushEach(
        found,
        bullMqCommands(
          { imports: bullMqImports, names: methodNames },
          undefined,
          used,
        ),
      );
    }
    return [...new Set(found)].toSorted(compareCodeUnit);
  };
  const commands: Record<ValkeyIdentity, string[]> = {
    api: commandsOf(closures.api),
    collaboration: commandsOf(closures.collaboration),
    "document-processing": commandsOf(closures["document-processing"]),
    "plane-worker": commandsOf(closures["plane-worker"]),
  };
  if (undeclared.size > 0) {
    panic(
      `Raw sends whose command is not a literal, missing from DYNAMIC_SENDS in scripts/valkey-commands.ts: ${[...undeclared].toSorted(compareCodeUnit).join(", ")}`,
    );
  }
  if (miscounted.size > 0) {
    panic(
      `Data reads in scripts/valkey-commands.ts whose count differs from DATA_READS; declare each read: ${[...miscounted].toSorted(compareCodeUnit).join(", ")}`,
    );
  }
  if (computed.size > 0) {
    panic(
      `Computed calls in a process that runs BullMQ or in a module that reaches a raw client, which may call a BullMQ or client method by a name this cannot read; call the method by name, or declare the call in COMPUTED_CALLS in scripts/valkey-commands.ts: ${[...computed].toSorted(compareCodeUnit).join(", ")}`,
    );
  }
  checkBullMqScripts(used);
  const stale = [
    ...Object.keys(DYNAMIC_SENDS),
    ...Object.keys(UNREAD_IMPORTS),
    ...Object.keys(DYNAMIC_LUA_COMMANDS),
    ...Object.keys(COMPUTED_CALLS),
    ...Object.keys(BULLMQ_DATA_READS),
    ...Object.keys(DATA_READS),
  ].filter((key) => !used.has(key));
  if (stale.length > 0) {
    panic(
      `Declarations in scripts/valkey-commands.ts that no call uses any more; remove them: ${stale.join(", ")}`,
    );
  }
  return commands;
};
