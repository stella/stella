import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type ModuleSummary,
  moduleSummary,
  validateFeatureAccessDeclarations,
} from "./feature-access-declarations";
import {
  KEEP_STORE_FILES,
  MAX_STORED_SUMMARIES,
  moduleSummaryContext,
  openModuleSummaryStore,
} from "./module-summary-store";

let directory = "";
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "module-summaries-"));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const CONTEXT = "a".repeat(64);
const FILE = "apps/api/src/example.ts";
const SOURCE = [
  'import value, { type T, other as renamed } from "./other";',
  'import * as tables from "./tables";',
  'export { renamed as shown } from "./list";',
  "export { value };",
  'export * from "./all";',
  'export const NAME = "constant", run = () => db.query.rows.findMany();',
  'export const lazy = () => import("./lazy");',
  `export const use = () => [tables.rows, \`piece \${value} end\`];`,
].join("\n");

const open = (context = CONTEXT) =>
  openModuleSummaryStore({ directory, context });

const store = (file: string, source: string, summary: ModuleSummary) => {
  const opened = open();
  opened.write(file, source, summary);
  opened.save();
};

test("a stored summary equals the one read from the source", () => {
  const summary = moduleSummary(FILE, SOURCE);
  expect(summary.exports.length).toBeGreaterThan(3);
  store(FILE, SOURCE, summary);
  expect(open().read(FILE, SOURCE)).toEqual(summary);
});

test("a changed source, name or reader misses", () => {
  store(FILE, SOURCE, moduleSummary(FILE, SOURCE));
  expect(open().read(FILE, `${SOURCE}\n`)).toBeUndefined();
  expect(open().read("apps/api/src/renamed.ts", SOURCE)).toBeUndefined();
  expect(open("b".repeat(64)).read(FILE, SOURCE)).toBeUndefined();
});

test("the context follows the source of the code that reads modules", () => {
  const reader = path.join(directory, "reader.ts");
  writeFileSync(reader, 'import "./helper";');
  const helper = path.join(directory, "helper.ts");
  writeFileSync(helper, "export const version = 1;");
  const before = moduleSummaryContext(reader);
  expect(moduleSummaryContext(reader)).toBe(before);
  writeFileSync(helper, "export const version = 2;");
  expect(moduleSummaryContext(reader)).not.toBe(before);
});

test("a torn or altered file is ignored", () => {
  store(FILE, SOURCE, moduleSummary(FILE, SOURCE));
  const file = path.join(directory, `${CONTEXT}.json`);
  const text = readFileSync(file, "utf-8");
  for (const damaged of [
    text.slice(0, -20),
    text.replace("constant", "altered!"),
    "[]",
  ]) {
    writeFileSync(file, damaged);
    expect(open().read(FILE, SOURCE)).toBeUndefined();
  }
});

test("concurrent runs never leave a partial file and keep valid entries", () => {
  const [first, second] = [open(), open()];
  first.write("one.ts", "export {};", moduleSummary("one.ts", "export {};"));
  second.write("two.ts", "export {};", moduleSummary("two.ts", "export {};"));
  first.save();
  second.save();
  expect(readdirSync(directory)).toEqual([`${CONTEXT}.json`]);
  expect(open().read("two.ts", "export {};")).toEqual(
    moduleSummary("two.ts", "export {};"),
  );
});

test("a run that adds nothing writes nothing, and old readers are pruned", () => {
  open().save();
  expect(readdirSync(directory)).toEqual([]);
  for (let index = 0; index <= KEEP_STORE_FILES; index += 1) {
    const context = String(index).repeat(64);
    const opened = open(context);
    opened.write(FILE, SOURCE, moduleSummary(FILE, SOURCE));
    opened.save();
    const written = new Date(2026, 0, index + 1);
    utimesSync(path.join(directory, `${context}.json`), written, written);
  }
  const last = open("f".repeat(64));
  last.write(FILE, SOURCE, moduleSummary(FILE, SOURCE));
  last.save();
  const kept = readdirSync(directory);
  expect(kept).toHaveLength(KEEP_STORE_FILES);
  expect(kept).toContain(`${"f".repeat(64)}.json`);
  expect(kept).not.toContain(`${"0".repeat(64)}.json`);
});

test("another run's unfinished write survives and takes no store file's place", () => {
  const live = `.${"c".repeat(64)}.1.tmp`;
  const abandoned = `.${"d".repeat(64)}.2.tmp`;
  for (const name of [live, abandoned]) {
    writeFileSync(path.join(directory, name), "{");
  }
  const died = new Date(0);
  utimesSync(path.join(directory, abandoned), died, died);
  const contexts = Array.from({ length: KEEP_STORE_FILES }, (_, index) =>
    String(index).repeat(64),
  );
  for (const context of contexts) {
    const opened = open(context);
    opened.write(FILE, SOURCE, moduleSummary(FILE, SOURCE));
    opened.save();
  }
  expect(readdirSync(directory).toSorted()).toEqual(
    [live, ...contexts.map((context) => `${context}.json`)].toSorted(),
  );
});

test("a full store drops what other runs added before this run's modules", () => {
  const summary = moduleSummary("one.ts", "export {};");
  store("other-run.ts", "export {};", summary);
  const opened = open();
  for (let index = 0; index < MAX_STORED_SUMMARIES; index += 1) {
    opened.write(`${index}.ts`, "export {};", summary);
  }
  opened.save();
  const reopened = open();
  expect(reopened.read("other-run.ts", "export {};")).toBeUndefined();
  for (const index of [0, MAX_STORED_SUMMARIES - 1]) {
    expect(reopened.read(`${index}.ts`, "export {};")).toEqual(summary);
  }
});

const storedFeature = (endpoint: string) => {
  const registry = {
    fixture: {
      enrolment: "invitation",
      ownership: {
        handlerDirectories: ["apps/api/src/routes/feature"],
        tableSchemaFiles: [],
        coreModules: ["apps/api/src/feature/stored-core.ts"],
        conditionalModules: [],
      },
    },
  } as const;
  return (source: string) => {
    const opened = open();
    const violations = validateFeatureAccessDeclarations({
      registry,
      endpoints: [{ file: endpoint, config: {} }],
      sources: new Map([
        ["apps/api/src/routes/feature/run.ts", "export const run = 1;"],
        ["apps/api/src/feature/stored-core.ts", "export const core = 1;"],
        [endpoint, source],
      ]),
      summaryStore: opened,
    });
    opened.save();
    return violations;
  };
};
const VIOLATING =
  'import { core } from "../feature/stored-core"; export const run = () => core;';

test("a violation introduced after a stored pass is still reported", () => {
  const endpoint = "apps/api/src/routes/stored-ordinary.ts";
  const validate = storedFeature(endpoint);
  expect(validate("export const run = () => true;")).toEqual([]);
  expect(validate("export const run = () => true;")).toEqual([]);
  expect(validate(VIOLATING)).toEqual([
    {
      file: endpoint,
      message: "source ownership requires featureAccess fixture",
    },
  ]);
  expect(validate(VIOLATING)).toHaveLength(1);
});

test("validation answers from the stored summary, not from a new parse", () => {
  const endpoint = "apps/api/src/routes/stored-answer.ts";
  const clean = "export const run = () => true;";
  // A summary the source does not have shows which of the two was read.
  store(endpoint, clean, moduleSummary(endpoint, VIOLATING));
  expect(storedFeature(endpoint)(clean)).toEqual([
    {
      file: endpoint,
      message: "source ownership requires featureAccess fixture",
    },
  ]);
});
