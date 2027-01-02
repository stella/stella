import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

const SCRIPT_PATH = path.resolve(import.meta.dir, "case-law-raw-layout.ts");
const LEGACY_MODULE_PATH = path.resolve(
  import.meta.dir,
  "../lib/legal-search/case-law-raw-legacy.ts",
);
const LAYOUT_MODULE_PATH = path.resolve(
  import.meta.dir,
  "../lib/legal-search/case-law-raw-layout.ts",
);
const SAMPLE_SOURCE_ID = "0190c6a4-0000-7000-8000-000000000001";
const SAMPLE_AFTER_ID = "0190c6a4-0000-7000-8000-000000000002";

const REFUSAL_EXIT_CODE = 2;

const FLAG_COMBINATIONS: readonly (readonly string[])[] = [
  ["sweep-legacy", "--apply"],
  ["sweep-legacy", "--apply", "--source", SAMPLE_SOURCE_ID],
  ["sweep-legacy", "--source", SAMPLE_SOURCE_ID, "--apply"],
  ["sweep-legacy", `--source=${SAMPLE_SOURCE_ID}`, "--apply"],
  [
    "sweep-legacy",
    "--apply",
    "--source",
    SAMPLE_SOURCE_ID,
    "--after",
    SAMPLE_AFTER_ID,
    "--page",
    "10",
  ],
  [
    "sweep-legacy",
    "--source",
    SAMPLE_SOURCE_ID,
    `--after=${SAMPLE_AFTER_ID}`,
    "--page=10",
    "--apply",
  ],
  ["sweep-legacy", "--apply", "--dry-run", "--source", SAMPLE_SOURCE_ID],
  ["sweep-legacy", "--dry-run", "--apply", "--source", SAMPLE_SOURCE_ID],
  ["sweep-legacy", "--apply=true", "--source", SAMPLE_SOURCE_ID],
  ["sweep-legacy", "--apply=1", "--source", SAMPLE_SOURCE_ID],
  ["sweep-legacy", "--apply=false", "--source", SAMPLE_SOURCE_ID],
  ["sweep-legacy", "--apply", "--force", "--source", SAMPLE_SOURCE_ID],
  ["sweep-legacy", "--apply", "--yes", "--source", SAMPLE_SOURCE_ID],
  ["sweep-legacy", "--apply", "--source", "not-a-uuid"],
  ["sweep-legacy", "--apply", "--page", "0", "--source", SAMPLE_SOURCE_ID],
  ["sweep-legacy", "--", "--apply", "--source", SAMPLE_SOURCE_ID],
];

const ENV_SETTINGS: readonly Record<string, string>[] = [
  {
    NODE_ENV: "production",
    DATABASE_URL: "postgres://127.0.0.1:1/unreachable",
    S3_ENDPOINT: "http://127.0.0.1:1",
    ALLOW_LEGACY_SWEEP: "1",
    ENABLE_LEGACY_SWEEP: "1",
    CASE_LAW_ALLOW_LEGACY_SWEEP: "1",
    LEGACY_SWEEP_APPLY: "1",
    FORCE: "1",
    CONFIRM: "true",
    YES: "1",
  },
  {
    NODE_ENV: "development",
    DATABASE_URL: "postgres://127.0.0.1:1/unreachable",
    S3_ENDPOINT: "http://127.0.0.1:1",
  },
  {
    NODE_ENV: "test",
    DATABASE_URL: "postgres://127.0.0.1:1/unreachable",
    S3_ENDPOINT: "http://127.0.0.1:1",
  },
  {},
];

const FORBIDDEN_DELETE_SYMBOLS = new Set([
  "deleteRawKeys",
  "deleteS3Object",
  "deleteS3ObjectWithSignal",
  "eraseRawDocument",
  "DeleteObjectCommand",
  "DeleteObjectsCommand",
  "sweepCaseLawRawDecision",
  "reconcileCaseLawRawSweeps",
]);

type ParsedSymbols = {
  identifiers: Set<string>;
  memberAccesses: Set<string>;
};

const collectAstSymbols = (filePath: string): ParsedSymbols => {
  const parsed = parseSync(filePath, readFileSync(filePath, "utf-8"));
  const identifiers = new Set<string>();
  const memberAccesses = new Set<string>();
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== "object") {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    const nodeType = Reflect.get(node, "type");
    const nodeName = Reflect.get(node, "name");
    if (nodeType === "Identifier" && typeof nodeName === "string") {
      identifiers.add(nodeName);
    }
    if (nodeType === "MemberExpression") {
      const object: unknown = Reflect.get(node, "object");
      const property: unknown = Reflect.get(node, "property");
      if (
        object !== null &&
        typeof object === "object" &&
        property !== null &&
        typeof property === "object"
      ) {
        const objectType = Reflect.get(object, "type");
        const objectName = Reflect.get(object, "name");
        const propertyType = Reflect.get(property, "type");
        const propertyName = Reflect.get(property, "name");
        if (
          objectType === "Identifier" &&
          typeof objectName === "string" &&
          propertyType === "Identifier" &&
          typeof propertyName === "string"
        ) {
          memberAccesses.add(`${objectName}.${propertyName}`);
        }
      }
    }
    for (const value of Object.values(node)) {
      visit(value);
    }
  };
  visit(parsed.program);
  return { identifiers, memberAccesses };
};

const runLayoutCli = (
  args: readonly string[],
  extraEnv: Record<string, string>,
) =>
  Bun.spawnSync({
    cmd: [process.execPath, SCRIPT_PATH, ...args],
    env: {
      PATH: process.env["PATH"] ?? "",
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

describe("case-law-raw-layout sweep-legacy refusal", () => {
  test("refuses --apply with every flag combination and environment setting before opening anything", () => {
    const messages = new Set<string>();
    for (const args of FLAG_COMBINATIONS) {
      for (const extraEnv of ENV_SETTINGS) {
        const result = runLayoutCli(args, extraEnv);
        const stdout = new TextDecoder().decode(result.stdout).trim();
        const stderr = new TextDecoder().decode(result.stderr).trim();
        expect(result.exitCode).toBe(REFUSAL_EXIT_CODE);
        expect(stdout).toBe("");
        expect(stderr.length).toBeGreaterThan(0);
        expect(stderr.split("\n")).toHaveLength(1);
        messages.add(stderr);
      }
    }
    // Every refusal prints the same single neutral sentence.
    expect(messages.size).toBe(1);
  });

  test("no delete call or lifting switch is reachable from sweep-legacy for any arguments", () => {
    const reachableModules = [
      SCRIPT_PATH,
      LEGACY_MODULE_PATH,
      LAYOUT_MODULE_PATH,
    ];
    for (const modulePath of reachableModules) {
      const { identifiers } = collectAstSymbols(modulePath);
      const foundDeleteSymbols = [...FORBIDDEN_DELETE_SYMBOLS].filter(
        (symbol) => identifiers.has(symbol),
      );
      expect(foundDeleteSymbols).toEqual([]);
    }

    const legacySymbols = collectAstSymbols(LEGACY_MODULE_PATH);
    expect(legacySymbols.memberAccesses.has("RAW_LAYOUT_MODE.PLAN")).toBe(true);
    expect(legacySymbols.memberAccesses.has("RAW_LAYOUT_MODE.APPLY")).toBe(
      false,
    );
    expect(legacySymbols.identifiers.has("LEGACY_RAW_SWEEP_MODE")).toBe(false);
    expect(legacySymbols.memberAccesses.has("process.env")).toBe(false);

    const scriptSymbols = collectAstSymbols(SCRIPT_PATH);
    expect(scriptSymbols.memberAccesses.has("process.env")).toBe(false);
  });
});
