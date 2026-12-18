import { describe, expect, test } from "bun:test";

import {
  checkSourceEnvReaders,
  type SourceEnvReader,
} from "./env-source-readers";
import { findEnvNameReads, unreadEnvKeyFailures } from "./env-tool";

const NAMES = new Set([
  "BUDGET_LIMIT",
  "BUDGET_WINDOW_MS",
  "CAP_LIST_ACTIVE",
  "CAP_LIST_DAILY",
  "CAP_REVIEW_ACTIVE",
  "CAP_REVIEW_DAILY",
  "FLAG_A",
  "FLAG_B",
  "GATE_FLOOR",
  "GET_KEY",
  "NAMED_KEY",
  "PUSH_KEY_ID",
  "PUSH_TEAM_ID",
  "TOPOLOGY_KEY",
  "W_ASSIGN",
  "W_COMPOUND",
  "W_DELETE",
  "W_INDEX",
  "W_TARGET",
  "W_UPDATE",
]);

const ENV_MODULES = new Set([
  "src/env-module.ts",
  "src/env.ts",
  "src/override-env.ts",
  "src/spread-env.ts",
]);

const SOURCES = new Map(
  Object.entries({
    "src/budget-schema.ts": [
      "const gate = { GATE_FLOOR: integer(1) };",
      "export const budgetSchema = {",
      "  ...gate,",
      "  BUDGET_LIMIT: integer(10),",
      '  "BUDGET_WINDOW_MS": integer(1000),',
      "} satisfies Record<string, Schema>;",
    ].join("\n"),
    "src/budget.ts": [
      "let reader: (() => Configuration) | null = null;",
      "export const bindBudgetReader = (read: () => Configuration) => {",
      "  reader = read;",
      "};",
      "const createBudgets = (get: () => Configuration) => ({",
      "  get max() { return get().BUDGET_LIMIT; },",
      '  window: get()["BUDGET_WINDOW_MS"],',
      "  floor: get().GATE_FLOOR,",
      "});",
    ].join("\n"),
    "src/push.ts": [
      "type PushSettings = { PUSH_KEY_ID?: string; PUSH_TEAM_ID?: string };",
      "export function readPushCredentials(settings: PushSettings) {",
      "  const { PUSH_KEY_ID: keyId, PUSH_TEAM_ID } = settings;",
      "  return keyId && PUSH_TEAM_ID;",
      "}",
      "export const describePush = (settings: PushSettings) => settings;",
    ].join("\n"),
    "src/constants.ts": 'export const NAMED_ENV = "NAMED_KEY";',
    "src/named.ts": [
      'import { NAMED_ENV } from "./constants";',
      "// MENTIONED_KEY is documented here and looked up nowhere.",
      "export const readNamed = (env: Env) =>",
      '  env[NAMED_ENV] ?? env.get("GET_KEY");',
      'export const label = "MENTIONED_KEY";',
    ].join("\n"),
    "src/unreadable.ts": [
      'import { shared } from "./shared";',
      'const computed = "COMPUTED_KEY";',
      "export const spreadSchema = { ...shared, BUDGET_LIMIT: integer(1) };",
      "export const computedSchema = { [computed]: integer(1) };",
      "export const builtSchema = buildSchema();",
      "export const readUnreadable = (env: Env) => env.BUDGET_LIMIT;",
    ].join("\n"),
    "src/caps-config.ts": [
      'const CAP_REVIEW_ACTIVE = "CAP_REVIEW_ACTIVE";',
      "export const CAP_ENV = {",
      '  list: { active: "CAP_LIST_ACTIVE", daily: "CAP_LIST_DAILY" },',
      '  review: { active: CAP_REVIEW_ACTIVE, daily: "CAP_REVIEW_DAILY" },',
      "} as const;",
      "export const LOOSE_ENV = { list: { active: readName() } } as const;",
    ].join("\n"),
    "src/writes.ts": [
      "export const writeKeys = (x: Env) => {",
      "  x.W_ASSIGN = 0;",
      '  x["W_INDEX"] = 1;',
      "  x.W_COMPOUND += 1;",
      "  x.W_UPDATE++;",
      "  ({ value: x.W_TARGET } = source);",
      "  [x.W_TARGET] = list;",
      "  delete x.W_DELETE;",
      "};",
    ].join("\n"),
    "src/shadow.ts": [
      'import { NAMED_ENV } from "./constants";',
      'const LOCAL_ENV = "GET_KEY";',
      "export const byParameter = (env: Env, NAMED_ENV: string) => env[NAMED_ENV];",
      "export const byLet = (env: Env) => {",
      "  let LOCAL_ENV = other();",
      "  return env[LOCAL_ENV];",
      "};",
      "export const byCatch = (env: Env) => {",
      "  try { run(); } catch (LOCAL_ENV) { return env[LOCAL_ENV]; }",
      "};",
      "export const byInnerConst = (env: Env) => {",
      "  { const LOCAL_ENV = other(); return env[LOCAL_ENV]; }",
      "};",
      "export const byVar = (env: Env) => {",
      "  if (ready) { var LOCAL_ENV = other(); }",
      "  return env[LOCAL_ENV];",
      "};",
      "export const byLoop = (env: Env) => {",
      "  for (const LOCAL_ENV of names) { env[LOCAL_ENV]; }",
      "};",
    ].join("\n"),
    "src/env-module.ts":
      "export const env = createServerEnv({});\nexport const envBase = env;",
    "src/caps.ts": [
      'import { env } from "./env-module";',
      'import { CAP_ENV, LOOSE_ENV } from "./caps-config";',
      'const LIST = "list";',
      "const capsFor = (kind: Kind) => ({",
      "  active: env[CAP_ENV[kind].active],",
      "});",
      "const describeCaps = (kind: Kind) => CAP_ENV[kind].active;",
      "const looseCaps = (kind: Kind) => env[LOOSE_ENV[kind].active];",
      'const literalCaps = () => env[CAP_ENV["list"].active];',
      "const constantCaps = () => env[CAP_ENV[LIST].active];",
      "const settingsCaps = (kind: Kind, settings: Settings) =>",
      "  settings[CAP_ENV[kind].active];",
      "const writtenCaps = (kind: Kind) => {",
      "  env[CAP_ENV[kind].active] = 0;",
      "};",
      "const localConstCaps = () => {",
      '  const kind = "list";',
      "  return env[CAP_ENV[kind].active];",
      "};",
      "const localLetCaps = () => {",
      "  let kind = pick();",
      "  return env[CAP_ENV[kind].active];",
      "};",
      "const nestedCaps = () => (kind: Kind) => env[CAP_ENV[kind].active];",
      "const keyLoopCaps = () => {",
      "  for (const kind of Object.keys(CAP_ENV)) { env[CAP_ENV[kind].active]; }",
      "};",
      "const entryLoopCaps = () => {",
      "  for (const [kind] of Object.entries(CAP_ENV)) { env[CAP_ENV[kind].active]; }",
      "};",
      "const listLoopCaps = () => {",
      '  for (const kind of ["list"]) { env[CAP_ENV[kind].active]; }',
      "};",
    ].join("\n"),
    "src/topology.ts": [
      'import { envBase } from "./env-module";',
      "const CLUSTERS = { q1: { topologyEnv: TOPOLOGY_ENV } } as const;",
      'const TOPOLOGY_ENV = "TOPOLOGY_KEY";',
      "const topology = (cluster: Cluster) => {",
      "  const { topologyEnv } = CLUSTERS[cluster];",
      "  return envBase[topologyEnv];",
      "};",
    ].join("\n"),
    "src/flags.ts": [
      'export type Flag = "FLAG_A" | "FLAG_B";',
      "export const FLAGS = { FLAG_A: 1, FLAG_B: 2 } as const satisfies Record<Flag, number>;",
      "export const LOOSE_FLAGS = { FLAG_A: 1 } as const;",
    ].join("\n"),
    "src/binding.ts": [
      "let held: ((flag: Flag) => boolean) | null = null;",
      "let unread: ((flag: Flag) => boolean) | null = null;",
      "export const bindFlagReader = (reader: (flag: Flag) => boolean): void => {",
      "  held = reader;",
      "};",
      "export const readFlag = (flag: Flag): boolean => held?.(flag) ?? false;",
      "export const bindLabelledReader = (",
      "  label: string,",
      "  reader: (flag: Flag) => boolean,",
      ") => reader(FIRST_FLAG);",
      "export const bindLooseReader = (reader: (flag: string) => boolean) => {};",
      "export const bindIgnoredReader = (reader: (flag: Flag) => boolean) => {",
      "  log(reader);",
      "};",
      "export const bindStoredReader = (reader: (flag: Flag) => boolean) => {",
      "  unread = reader;",
      "};",
      "export const readUnread = (label: string) => unread?.(label);",
    ].join("\n"),
    "src/env.ts": [
      "const envApi = createServerEnv({});",
      "const validated = { ...envApi, OWN_SETTING: 1 };",
      "import {",
      "  bindFlagReader,",
      "  bindIgnoredReader,",
      "  bindLabelledReader,",
      "  bindLooseReader,",
      "  bindStoredReader,",
      '} from "./binding";',
      "bindFlagReader((flag) => validated[flag]);",
      "bindLooseReader((flag) => validated[flag]);",
      "bindIgnoredReader((flag) => validated[flag]);",
      "bindStoredReader((flag) => validated[flag]);",
      'bindLabelledReader((flag) => validated[flag], "flags");',
    ].join("\n"),
    "src/defaults-reader.ts": [
      'import { bindFlagReader } from "./binding";',
      "const defaults = { FLAG_A: false, FLAG_B: false };",
      "bindFlagReader((flag) => defaults[flag]);",
    ].join("\n"),
    "src/override-env.ts": [
      'import { bindFlagReader } from "./binding";',
      "const envApi = createServerEnv({});",
      "const validated = { ...envApi, FLAG_B: true };",
      "bindFlagReader((flag) => validated[flag]);",
    ].join("\n"),
    "src/spread-env.ts": [
      'import { bindFlagReader } from "./binding";',
      "const envApi = createServerEnv({});",
      "const validated = { ...envApi, ...overrides };",
      "bindFlagReader((flag) => validated[flag]);",
    ].join("\n"),
    "src/constant-reader.ts": [
      'import { bindFlagReader } from "./binding";',
      "bindFlagReader(() => true);",
    ].join("\n"),
    "src/clipboard.rs": 'const DEBUG_ENV: &str = "NAMED_KEY";',
  }),
);

const check = (reader: SourceEnvReader) =>
  checkSourceEnvReaders({
    readers: { reader },
    envModules: ENV_MODULES,
    names: NAMES,
    sources: SOURCES,
  });

type LookupOptions = {
  file: string;
  symbols: readonly [string, ...string[]];
  keys: Extract<SourceEnvReader, { type: "lookup" }>["keys"];
};

const lookup = ({ file, symbols, keys }: LookupOptions): SourceEnvReader => ({
  type: "lookup",
  file,
  symbols,
  keys,
});

const schema = (file: string, symbol: string) =>
  ({ type: "schema", file, symbol }) as const;

const named = (...names: string[]) => ({ type: "named", names }) as const;

const BUDGET_SCHEMA = schema("src/budget-schema.ts", "budgetSchema");

type RoutedOptions = { file: string; symbol: string; map: string };

const routed = ({ file, symbol, map }: RoutedOptions): SourceEnvReader => ({
  type: "routed",
  file,
  symbol,
  map,
});

type TypedOptions = { file: string; binding: string; record: string };

const typed = ({ file, binding, record }: TypedOptions): SourceEnvReader => ({
  type: "typed",
  file,
  binding,
  keyType: "Flag",
  record: { file: "src/flags.ts", symbol: record },
});

const fix = "Fix the citation in scripts/env-source-readers.ts.";

describe("source environment readers", () => {
  test.each([
    [
      "schema keys a bound configuration is read by",
      lookup({
        file: "src/budget.ts",
        symbols: ["createBudgets"],
        keys: BUDGET_SCHEMA,
      }),
      ["GATE_FLOOR", "BUDGET_LIMIT", "BUDGET_WINDOW_MS"],
    ],
    [
      "type-literal keys destructured, one renamed",
      lookup({
        file: "src/push.ts",
        symbols: ["readPushCredentials"],
        keys: schema("src/push.ts", "PushSettings"),
      }),
      ["PUSH_KEY_ID", "PUSH_TEAM_ID"],
    ],
    [
      "keys looked up by an imported constant and by get()",
      lookup({
        file: "src/named.ts",
        symbols: ["readNamed"],
        keys: named("NAMED_KEY", "GET_KEY"),
      }),
      ["NAMED_KEY", "GET_KEY"],
    ],
    [
      "keys routed through a field of an imported map",
      routed({ file: "src/caps.ts", symbol: "capsFor", map: "CAP_ENV" }),
      ["CAP_LIST_ACTIVE", "CAP_REVIEW_ACTIVE"],
    ],
    [
      "a key destructured from a map entry",
      routed({ file: "src/topology.ts", symbol: "topology", map: "CLUSTERS" }),
      ["TOPOLOGY_KEY"],
    ],
    [
      "keys routed by a loop over the map's keys",
      routed({ file: "src/caps.ts", symbol: "keyLoopCaps", map: "CAP_ENV" }),
      ["CAP_LIST_ACTIVE", "CAP_REVIEW_ACTIVE"],
    ],
    [
      "keys routed by a loop over the map's entries",
      routed({ file: "src/caps.ts", symbol: "entryLoopCaps", map: "CAP_ENV" }),
      ["CAP_LIST_ACTIVE", "CAP_REVIEW_ACTIVE"],
    ],
    [
      "keys typed by a binding and a total record",
      typed({ file: "src/env.ts", binding: "bindFlagReader", record: "FLAGS" }),
      ["FLAG_A", "FLAG_B"],
    ],
  ])("covers %s", (_label, reader, keys) => {
    const { failures, reads } = check(reader);
    expect(failures).toEqual([]);
    expect([...reads.keys()]).toEqual(keys);
  });

  test.each([
    [
      "a schema entry citing a declaration that only stores a reader",
      lookup({
        file: "src/budget.ts",
        symbols: ["bindBudgetReader"],
        keys: BUDGET_SCHEMA,
      }),
      "bindBudgetReader in src/budget.ts never look up GATE_FLOOR, BUDGET_LIMIT, BUDGET_WINDOW_MS.",
    ],
    [
      "a schema entry citing a function that passes the settings on",
      lookup({
        file: "src/push.ts",
        symbols: ["describePush"],
        keys: schema("src/push.ts", "PushSettings"),
      }),
      "describePush in src/push.ts never look up PUSH_KEY_ID, PUSH_TEAM_ID.",
    ],
    [
      "a named entry citing a declaration-only constant",
      lookup({
        file: "src/constants.ts",
        symbols: ["NAMED_ENV"],
        keys: named("NAMED_KEY"),
      }),
      "NAMED_ENV in src/constants.ts never look up NAMED_KEY.",
    ],
    [
      "a key only mentioned in a comment and a string",
      lookup({
        file: "src/named.ts",
        symbols: ["readNamed"],
        keys: named("NAMED_KEY", "MENTIONED_KEY"),
      }),
      "readNamed in src/named.ts never look up MENTIONED_KEY.",
    ],
    [
      "a Rust file",
      lookup({
        file: "src/clipboard.rs",
        symbols: ["DEBUG_ENV"],
        keys: named("NAMED_KEY"),
      }),
      "src/clipboard.rs is not a TypeScript or JavaScript module.",
    ],
    [
      "a missing reader file",
      lookup({
        file: "src/absent.ts",
        symbols: ["readAbsent"],
        keys: named("NAMED_KEY"),
      }),
      "src/absent.ts does not exist.",
    ],
    [
      "a symbol the reader does not declare",
      lookup({
        file: "src/named.ts",
        symbols: ["readRenamed"],
        keys: named("NAMED_KEY"),
      }),
      "src/named.ts declares no readRenamed.",
    ],
    [
      "a schema the file does not declare",
      lookup({
        file: "src/budget.ts",
        symbols: ["createBudgets"],
        keys: schema("src/budget-schema.ts", "renamedSchema"),
      }),
      "src/budget-schema.ts declares no schema renamedSchema.",
    ],
    [
      "a spread of an imported schema",
      lookup({
        file: "src/unreadable.ts",
        symbols: ["readUnreadable"],
        keys: schema("src/unreadable.ts", "spreadSchema"),
      }),
      "src/unreadable.ts spreadSchema holds a spread of something not declared in the file, so its keys cannot be read statically; make it an object literal, v.object({ ... }) or a type literal, or list the keys by name.",
    ],
    [
      "a computed schema key",
      lookup({
        file: "src/unreadable.ts",
        symbols: ["readUnreadable"],
        keys: schema("src/unreadable.ts", "computedSchema"),
      }),
      "src/unreadable.ts computedSchema holds a computed key, so its keys cannot be read statically; make it an object literal, v.object({ ... }) or a type literal, or list the keys by name.",
    ],
    [
      "a schema built by a call",
      lookup({
        file: "src/unreadable.ts",
        symbols: ["readUnreadable"],
        keys: schema("src/unreadable.ts", "builtSchema"),
      }),
      "src/unreadable.ts builtSchema holds a call other than v.object({ ... }), so its keys cannot be read statically; make it an object literal, v.object({ ... }) or a type literal, or list the keys by name.",
    ],
    [
      "a routed entry whose symbol only names the map value",
      routed({ file: "src/caps.ts", symbol: "describeCaps", map: "CAP_ENV" }),
      "describeCaps in src/caps.ts looks up no key taken from CAP_ENV.",
    ],
    [
      "a routed map holding a computed value",
      routed({ file: "src/caps.ts", symbol: "looseCaps", map: "LOOSE_ENV" }),
      "LOOSE_ENV.active holds a value that is not a key literal or a constant holding one.",
    ],
    [
      "a binding handed a function that looks nothing up",
      typed({
        file: "src/constant-reader.ts",
        binding: "bindFlagReader",
        record: "FLAGS",
      }),
      "src/constant-reader.ts hands bindFlagReader no reader that looks up its parameter.",
    ],
    [
      "a binding that does not type its reader's key",
      typed({
        file: "src/env.ts",
        binding: "bindLooseReader",
        record: "FLAGS",
      }),
      "bindLooseReader takes no reader of a Flag key.",
    ],
    [
      "a binding handed its reader at another position",
      typed({
        file: "src/env.ts",
        binding: "bindLabelledReader",
        record: "FLAGS",
      }),
      "src/env.ts hands bindLabelledReader no reader that looks up its parameter.",
    ],
    [
      "a binding that never calls or stores its reader",
      typed({
        file: "src/env.ts",
        binding: "bindIgnoredReader",
        record: "FLAGS",
      }),
      "bindIgnoredReader neither calls its reader nor stores it for an exported function that calls it with a Flag.",
    ],
    [
      "a binding whose stored reader no function calls with the key type",
      typed({
        file: "src/env.ts",
        binding: "bindStoredReader",
        record: "FLAGS",
      }),
      "bindStoredReader neither calls its reader nor stores it for an exported function that calls it with a Flag.",
    ],
    [
      "a routed lookup at a literal map entry",
      routed({ file: "src/caps.ts", symbol: "literalCaps", map: "CAP_ENV" }),
      "literalCaps in src/caps.ts looks up no key taken from CAP_ENV.",
    ],
    [
      "a routed lookup at a constant map entry",
      routed({ file: "src/caps.ts", symbol: "constantCaps", map: "CAP_ENV" }),
      "constantCaps in src/caps.ts looks up no key taken from CAP_ENV.",
    ],
    [
      "a routed lookup on something other than the environment",
      routed({ file: "src/caps.ts", symbol: "settingsCaps", map: "CAP_ENV" }),
      "settingsCaps in src/caps.ts reads CAP_LIST_ACTIVE, CAP_REVIEW_ACTIVE from something other than the environment.",
    ],
    [
      "a routed lookup at a function-local constant",
      routed({ file: "src/caps.ts", symbol: "localConstCaps", map: "CAP_ENV" }),
      "localConstCaps in src/caps.ts looks up no key taken from CAP_ENV.",
    ],
    [
      "a routed lookup at a function-local let",
      routed({ file: "src/caps.ts", symbol: "localLetCaps", map: "CAP_ENV" }),
      "localLetCaps in src/caps.ts looks up no key taken from CAP_ENV.",
    ],
    [
      "a routed lookup at a parameter of an inner function",
      routed({ file: "src/caps.ts", symbol: "nestedCaps", map: "CAP_ENV" }),
      "nestedCaps in src/caps.ts looks up no key taken from CAP_ENV.",
    ],
    [
      "a routed lookup in a loop over something other than the map",
      routed({ file: "src/caps.ts", symbol: "listLoopCaps", map: "CAP_ENV" }),
      "listLoopCaps in src/caps.ts looks up no key taken from CAP_ENV.",
    ],
    [
      "a typed reader looking its key up outside the environment",
      typed({
        file: "src/defaults-reader.ts",
        binding: "bindFlagReader",
        record: "FLAGS",
      }),
      "src/defaults-reader.ts hands bindFlagReader a reader that reads FLAG_A, FLAG_B from something other than the environment.",
    ],
    [
      "a typed reader on an environment copy that overrides a key",
      typed({
        file: "src/override-env.ts",
        binding: "bindFlagReader",
        record: "FLAGS",
      }),
      "src/override-env.ts hands bindFlagReader a reader that reads FLAG_B from something other than the environment.",
    ],
    [
      "a typed reader on an environment copy with another spread",
      typed({
        file: "src/spread-env.ts",
        binding: "bindFlagReader",
        record: "FLAGS",
      }),
      "src/spread-env.ts hands bindFlagReader a reader that reads FLAG_A, FLAG_B from something other than the environment.",
    ],
    [
      "a routed write",
      routed({ file: "src/caps.ts", symbol: "writtenCaps", map: "CAP_ENV" }),
      "writtenCaps in src/caps.ts looks up no key taken from CAP_ENV.",
    ],
    [
      "keys only written, updated or deleted",
      lookup({
        file: "src/writes.ts",
        symbols: ["writeKeys"],
        keys: named(
          "W_ASSIGN",
          "W_INDEX",
          "W_COMPOUND",
          "W_UPDATE",
          "W_TARGET",
          "W_DELETE",
        ),
      }),
      "writeKeys in src/writes.ts never look up W_ASSIGN, W_INDEX, W_COMPOUND, W_UPDATE, W_TARGET, W_DELETE.",
    ],
    [
      "a record that is not total over the key type",
      typed({
        file: "src/env.ts",
        binding: "bindFlagReader",
        record: "LOOSE_FLAGS",
      }),
      "src/flags.ts declares no LOOSE_FLAGS satisfying Record<Flag, ...>.",
    ],
  ])("rejects %s", (_label, reader, problem) => {
    const { failures, reads } = check(reader);
    expect(failures).toEqual([
      `SOURCE_ENV_READERS "reader": ${problem} ${fix}`,
    ]);
    expect(reads.size).toBe(0);
  });

  test.each([
    ["a parameter", "byParameter", "NAMED_KEY"],
    ["a let", "byLet", "GET_KEY"],
    ["a catch binding", "byCatch", "GET_KEY"],
    ["an inner const", "byInnerConst", "GET_KEY"],
    ["a nested var", "byVar", "GET_KEY"],
    ["a loop variable", "byLoop", "GET_KEY"],
  ])("rejects a key constant %s shadows", (_label, symbol, key) => {
    expect(
      check(
        lookup({ file: "src/shadow.ts", symbols: [symbol], keys: named(key) }),
      ).failures,
    ).toEqual([
      `SOURCE_ENV_READERS "reader": ${symbol} in src/shadow.ts never look up ${key}. ${fix}`,
    ]);
  });

  test("rejects a covered key no schema declares", () => {
    expect(
      checkSourceEnvReaders({
        readers: {
          reader: lookup({
            file: "src/named.ts",
            symbols: ["readNamed"],
            keys: named("NAMED_KEY", "GET_KEY"),
          }),
        },
        envModules: ENV_MODULES,
        names: new Set(["NAMED_KEY"]),
        sources: SOURCES,
      }).failures,
    ).toEqual([
      `SOURCE_ENV_READERS "reader": it covers GET_KEY, which no schema declares. ${fix}`,
    ]);
  });

  test("audits a planted unread key, a mention-only key and a parser key", () => {
    const names = new Set([
      "BUDGET_LIMIT",
      "MENTIONED_KEY",
      "PLANTED_UNREAD_KEY",
    ]);
    const reads = new Set(
      findEnvNameReads({
        context: {
          envModules: new Set(),
          rustEnvHelpers: new Map(),
          sources: SOURCES,
        },
        file: "src/named.ts",
        names,
        text: SOURCES.get("src/named.ts") ?? "",
      }),
    );
    const { reads: sourceReads } = checkSourceEnvReaders({
      readers: {
        budget: lookup({
          file: "src/budget.ts",
          symbols: ["createBudgets"],
          keys: BUDGET_SCHEMA,
        }),
      },
      envModules: ENV_MODULES,
      names,
      sources: SOURCES,
    });
    for (const name of sourceReads.keys()) {
      reads.add(name);
    }
    expect(
      unreadEnvKeyFailures({
        dependencyReaders: {},
        names,
        reads,
        root: "",
      }).map((failure) => failure.split(":").at(0)),
    ).toEqual(["MENTIONED_KEY", "PLANTED_UNREAD_KEY"]);
  });
});
