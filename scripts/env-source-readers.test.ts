import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkSourceEnvReaders,
  type SourceEnvReader,
} from "./env-source-readers";
import { findEnvNameReads, unreadEnvKeyFailures } from "./env-tool";

const NAMES = new Set([
  "BUDGET_LIMIT",
  "BUDGET_WINDOW_MS",
  "GATE_FLOOR",
  "INDEX_POLL_MS",
  "NAMED_KEY",
  "PUSH_KEY_ID",
  "PUSH_TEAM_ID",
  "RUST_KEY",
]);

const FILES = {
  "src/budget-schema.ts": [
    "const gate = { GATE_FLOOR: integer(1) };",
    "export const budgetSchema = {",
    "  ...gate,",
    "  BUDGET_LIMIT: integer(10),",
    '  "BUDGET_WINDOW_MS": integer(1000),',
    "} satisfies Record<string, Schema>;",
  ].join("\n"),
  "src/budget.ts": [
    "export const bindBudgetReader = (read: () => Configuration) => {",
    "  reader = read;",
    "};",
  ].join("\n"),
  "src/index.ts": [
    "export const indexSchema = v.object({ INDEX_POLL_MS: integer(5) });",
    "export const readIndexConfig = (environment = process.env) =>",
    "  v.parse(indexSchema, environment);",
  ].join("\n"),
  "src/push.ts": [
    "type PushSettings = { PUSH_KEY_ID?: string; PUSH_TEAM_ID?: string };",
    "export function readPushCredentials(settings: PushSettings) {",
    "  return settings;",
    "}",
  ].join("\n"),
  "src/named.ts": [
    "// MENTIONED_KEY is documented here and read nowhere.",
    'export const NAMED_ENV = "NAMED_KEY";',
    "export const readNamed = (env: Env) => env[NAMED_ENV];",
  ].join("\n"),
  "src/unreadable.ts": [
    'import { shared } from "./shared";',
    'const computed = "COMPUTED_KEY";',
    "export const spreadSchema = { ...shared, BUDGET_LIMIT: integer(1) };",
    "export const computedSchema = { [computed]: integer(1) };",
    "export const builtSchema = buildSchema();",
    "export const readUnreadable = () => undefined;",
  ].join("\n"),
  "src/clipboard.rs": [
    'const DEBUG_ENV: &str = "RUST_KEY";',
    '// "NAMED_KEY" once configured this.',
    "#[cfg(test)]",
    'mod tests { const KEY: &str = "PUSH_KEY_ID"; }',
  ].join("\n"),
};

type FixtureCheck = (
  readers: Readonly<Record<string, SourceEnvReader>>,
) => ReturnType<typeof checkSourceEnvReaders>;

const withSources = (run: (check: FixtureCheck) => void) => {
  const root = mkdtempSync(path.join(tmpdir(), "env-source-readers-"));
  try {
    mkdirSync(path.join(root, "src"));
    for (const [file, text] of Object.entries(FILES)) {
      writeFileSync(path.join(root, file), text);
    }
    run((readers) => checkSourceEnvReaders({ readers, names: NAMES, root }));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
};

type SchemaReaderOptions = {
  file: string;
  symbol: string;
  schema: string;
  schemaFile?: string;
};

const schemaReader = ({
  file,
  symbol,
  schema,
  schemaFile = file,
}: SchemaReaderOptions): SourceEnvReader => ({
  file,
  symbol,
  keys: { type: "schema", file: schemaFile, symbol: schema },
});

type NamedReaderOptions = {
  file: string;
  symbol: string;
  names: readonly string[];
};

const namedReader = ({
  file,
  symbol,
  names,
}: NamedReaderOptions): SourceEnvReader => ({
  file,
  symbol,
  keys: { type: "named", names },
});

const fix = "Fix the citation in scripts/env-source-readers.ts.";

describe("source environment readers", () => {
  test.each([
    [
      "an object literal with a same-file spread",
      schemaReader({
        file: "src/budget.ts",
        symbol: "bindBudgetReader",
        schema: "budgetSchema",
        schemaFile: "src/budget-schema.ts",
      }),
      ["GATE_FLOOR", "BUDGET_LIMIT", "BUDGET_WINDOW_MS"],
    ],
    [
      "v.object({ ... })",
      schemaReader({
        file: "src/index.ts",
        symbol: "readIndexConfig",
        schema: "indexSchema",
      }),
      ["INDEX_POLL_MS"],
    ],
    [
      "a type literal",
      schemaReader({
        file: "src/push.ts",
        symbol: "readPushCredentials",
        schema: "PushSettings",
      }),
      ["PUSH_KEY_ID", "PUSH_TEAM_ID"],
    ],
    [
      "key names held as values",
      namedReader({
        file: "src/named.ts",
        symbol: "NAMED_ENV",
        names: ["NAMED_KEY"],
      }),
      ["NAMED_KEY"],
    ],
    [
      "a Rust constant outside tests",
      namedReader({
        file: "src/clipboard.rs",
        symbol: "DEBUG_ENV",
        names: ["RUST_KEY"],
      }),
      ["RUST_KEY"],
    ],
  ])("reads every key of %s", (_label, reader, keys) => {
    withSources((check) => {
      const { failures, reads } = check({ reader });
      expect(failures).toEqual([]);
      expect([...reads.keys()]).toEqual(keys);
    });
  });

  test.each([
    [
      "a missing reader file",
      namedReader({
        file: "src/absent.ts",
        symbol: "readAbsent",
        names: ["NAMED_KEY"],
      }),
      "src/absent.ts does not exist.",
    ],
    [
      "a symbol the reader does not declare",
      namedReader({
        file: "src/named.ts",
        symbol: "readRenamed",
        names: ["NAMED_KEY"],
      }),
      "src/named.ts declares no readRenamed.",
    ],
    [
      "a Rust symbol the file does not declare",
      namedReader({
        file: "src/clipboard.rs",
        symbol: "RENAMED_ENV",
        names: ["RUST_KEY"],
      }),
      "src/clipboard.rs declares no RENAMED_ENV.",
    ],
    [
      "a schema the file does not declare",
      schemaReader({
        file: "src/index.ts",
        symbol: "readIndexConfig",
        schema: "renamedSchema",
      }),
      "src/index.ts declares no schema renamedSchema.",
    ],
    [
      "a key the reader only mentions in a comment",
      namedReader({
        file: "src/named.ts",
        symbol: "NAMED_ENV",
        names: ["NAMED_KEY", "MENTIONED_KEY"],
      }),
      "src/named.ts never spells MENTIONED_KEY.",
    ],
    [
      "a Rust key named only in a comment or a test",
      namedReader({
        file: "src/clipboard.rs",
        symbol: "DEBUG_ENV",
        names: ["NAMED_KEY", "PUSH_KEY_ID"],
      }),
      "src/clipboard.rs never spells NAMED_KEY, PUSH_KEY_ID.",
    ],
    [
      "a spread of an imported schema",
      schemaReader({
        file: "src/unreadable.ts",
        symbol: "readUnreadable",
        schema: "spreadSchema",
      }),
      "src/unreadable.ts spreadSchema holds a spread of something not declared in the file, so its keys cannot be read statically; make it an object literal, v.object({ ... }) or a type literal, or list the keys by name.",
    ],
    [
      "a computed schema key",
      schemaReader({
        file: "src/unreadable.ts",
        symbol: "readUnreadable",
        schema: "computedSchema",
      }),
      "src/unreadable.ts computedSchema holds a computed key, so its keys cannot be read statically; make it an object literal, v.object({ ... }) or a type literal, or list the keys by name.",
    ],
    [
      "a schema built by a call",
      schemaReader({
        file: "src/unreadable.ts",
        symbol: "readUnreadable",
        schema: "builtSchema",
      }),
      "src/unreadable.ts builtSchema holds a call other than v.object({ ... }), so its keys cannot be read statically; make it an object literal, v.object({ ... }) or a type literal, or list the keys by name.",
    ],
  ])("rejects %s", (_label, reader, problem) => {
    withSources((check) => {
      const { failures, reads } = check({ reader });
      expect(failures).toEqual([
        `SOURCE_ENV_READERS "reader": ${problem} ${fix}`,
      ]);
      expect(reads.size).toBe(0);
    });
  });

  test("rejects a covered key no schema declares", () => {
    withSources((check) => {
      expect(
        check({
          reader: namedReader({
            file: "src/named.ts",
            symbol: "NAMED_ENV",
            names: ["NAMED_ENV"],
          }),
        }).failures,
      ).toEqual([
        `SOURCE_ENV_READERS "reader": it covers NAMED_ENV, which no schema declares. ${fix}`,
      ]);
    });
  });

  test("audits a planted unread key, a mention-only key and a parser key", () => {
    withSources((check) => {
      const names = new Set([
        "BUDGET_LIMIT",
        "MENTIONED_KEY",
        "PLANTED_UNREAD_KEY",
      ]);
      const reads = new Set(
        findEnvNameReads({
          envModules: new Set(),
          file: "src/named.ts",
          names,
          text: FILES["src/named.ts"],
        }),
      );
      const { reads: sourceReads } = check({
        budget: schemaReader({
          file: "src/budget.ts",
          symbol: "bindBudgetReader",
          schema: "budgetSchema",
          schemaFile: "src/budget-schema.ts",
        }),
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
});
