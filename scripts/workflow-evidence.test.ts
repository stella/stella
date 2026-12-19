import { expect, test } from "bun:test";

import {
  missingBrowserOutcomes,
  missingEvidence,
  registeredWorkflow,
  workflowTest,
  writeCapabilities,
} from "./workflow-evidence";

const id = "matters.archive";
const file = workflowTest(id);
const valid = `
import archive from "@/api/handlers/workspaces/archive";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
testWriteWorkflow(archive, "archive a matter", async verify => { await verify(fixture); });
`;

test("the public catalog distinguishes reads, writes and destructive writes", () => {
  const markdown = [
    "| `tasks.get` | read |",
    "| `tasks.create` | write |",
    "| `tasks.delete` | write, destructive |",
    "## Waived internal handlers",
    "| Reason | Count |",
  ].join("\n");
  expect(writeCapabilities(markdown)).toEqual(["tasks.create", "tasks.delete"]);
  expect(() => writeCapabilities(markdown.replace("read", "unknown"))).toThrow(
    "Unknown capability access",
  );
  expect(() => writeCapabilities("empty")).toThrow("No write");
});

test("registration binds an unconditional executable call to the actual subject", () => {
  expect(registeredWorkflow(id, file, valid)).toBe(true);
  for (const source of [
    "// testWriteWorkflow(archive)",
    'test("archive", () => expect(true).toBe(true))',
    valid.replace("workspaces/archive", "tasks/archive"),
    valid.replace("import archive", "import type archive"),
    valid.replace("helpers/write-workflow", "helpers/double"),
    valid.replace("(archive,", "(fake,"),
    valid.replace("testWriteWorkflow(", "testWriteWorkflow.skip("),
    valid.replace("testWriteWorkflow(", "if (enabled) testWriteWorkflow("),
    valid.replace("async verify", "async ()"),
    `${valid}test.only("other", () => {});`,
  ]) {
    expect(registeredWorkflow(id, file, source)).toBe(false);
  }
});

test("Postgres registrations must be discoverable by the gated runner", () => {
  const gated = valid.replaceAll(
    "testWriteWorkflow",
    "testPostgresWriteWorkflow",
  );
  const path = workflowTest(id, true);
  expect(registeredWorkflow(id, path, gated)).toBe(false);
  const runnable = gated.replace("});", '}, "STELLA_RUN_POSTGRES_TESTS");');
  expect(registeredWorkflow(id, path, runnable)).toBe(true);
  const step = "await verify(fixture);";
  expect(
    registeredWorkflow(
      id,
      path,
      runnable.replace(
        step,
        "await withClients(async () => { await verify(fixture); });",
      ),
    ),
  ).toBe(true);
  for (const body of [
    "",
    "await seedOnly(); /* await verify(fixture); */",
    "verify(fixture);",
    "await verify();",
    step.repeat(2),
  ]) {
    expect(
      registeredWorkflow(
        id,
        path,
        runnable.replace(step, () => body),
      ),
    ).toBe(false);
  }
  expect(
    registeredWorkflow(id, path, runnable.replace("TESTS", "\\u0054ESTS")),
  ).toBe(false);
  expect(registeredWorkflow(id, path, valid)).toBe(false);
});

test("new gaps, deleted tests and weakened registrations fail while legacy gaps may shrink", () => {
  const current = {
    previous: new Set([id]),
    previousFiles: new Set([file]),
    writes: [id],
    enforce: () => true,
    source: () => undefined,
  };
  expect(missingEvidence(current)).toHaveLength(1);
  expect(missingEvidence({ ...current, writes: [] })).toEqual([]);
  const legacy = { ...current, previousFiles: new Set<string>() };
  expect(missingEvidence(legacy)).toEqual([]);
  const added = { ...legacy, previous: new Set<string>() };
  expect(missingEvidence(added)).toHaveLength(1);
  const source = (path: string) => (path === file ? valid : undefined);
  expect(missingEvidence({ ...added, source })).toEqual([]);
  // An unchanged file left by a retired capability does not establish
  // enrollment when the write is introduced again.
  const revived = {
    ...added,
    previousFiles: new Set([file]),
    enforce: () => false,
  };
  expect(missingEvidence({ ...revived, source })).toEqual([]);
  expect(
    missingEvidence({
      ...revived,
      source: (path) => source(path)?.replace("await verify(fixture);", ""),
    }),
  ).toHaveLength(1);
  expect(
    missingEvidence({
      ...current,
      source: (path) => source(path)?.replace("archive,", "fake,"),
    }),
  ).toHaveLength(1);
});

test("removing an outcome together with its evidence cannot lower the browser floor", () => {
  const base =
    '/* @core-comment */ const CORE_WORKFLOW = { edit: "@core-edit", close: "@core-close" }';
  expect(missingBrowserOutcomes(base, ["@core-edit", "@core-new"])).toEqual([
    "Restore browser outcome @core-close",
  ]);
  expect(
    missingBrowserOutcomes(base, ["@core-close", "@core-edit", "@core-new"]),
  ).toEqual([]);
  expect(() => missingBrowserOutcomes("", [])).toThrow("No core");
});
