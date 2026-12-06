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
    "src/caps.ts": [
      'import { CAP_ENV, LOOSE_ENV } from "./caps-config";',
      "const capsFor = (kind: Kind) => ({",
      "  active: env[CAP_ENV[kind].active],",
      "});",
      "const describeCaps = (kind: Kind) => CAP_ENV[kind].active;",
      "const looseCaps = (kind: Kind) => env[LOOSE_ENV[kind].active];",
    ].join("\n"),
    "src/topology.ts": [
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
      "export const bindFlagReader = (reader: (flag: Flag) => boolean): void => {",
      "  held = reader;",
      "};",
      "export const bindLooseReader = (reader: (flag: string) => boolean) => {};",
    ].join("\n"),
    "src/env.ts": [
      'import { bindFlagReader, bindLooseReader } from "./binding";',
      "bindFlagReader((flag) => validated[flag]);",
      "bindLooseReader((flag) => validated[flag]);",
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
      "src/constant-reader.ts hands bindFlagReader no function that looks up its parameter.",
    ],
    [
      "a binding that does not type its reader's key",
      typed({
        file: "src/env.ts",
        binding: "bindLooseReader",
        record: "FLAGS",
      }),
      "bindLooseReader does not declare its reader's key as Flag.",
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
          rustEnvHelpers: new Set(),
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
