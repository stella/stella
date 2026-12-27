import { expect, test } from "bun:test";

import { NAMED_WINDOWS } from "../apps/desktop/src/mainview/named-windows";
import { writeCapabilities } from "./capability-document";
import {
  missingBrowserOutcomes,
  missingEvidence,
  registeredWorkflow,
  workflowScope,
  workflowTest,
} from "./workflow-evidence";
import {
  expoInventory,
  modelActionInventory,
  workflowInventory,
  writeInventory,
} from "./workflow-inventory";

const id = "matters.archive";
const file = workflowTest(id);
const valid = `
import archive from "@/api/handlers/workspaces/archive";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
testWriteWorkflow(archive, "archive a matter", async verify => { await verify(fixture); });
`;

test("suite fixtures retain the real verifier and cannot replace gated Postgres", () => {
  const suite = valid
    .replaceAll("testWriteWorkflow", "testRlsWriteWorkflow")
    .replace("helpers/write-workflow", "helpers/rls-write-workflow");
  expect(registeredWorkflow(id, file, suite)).toBe(true);
  expect(
    registeredWorkflow(id, file, suite.replace("await verify", "verify")),
  ).toBe(false);
  expect(
    registeredWorkflow(id, file, suite.replace("rls-write-workflow", "other")),
  ).toBe(false);
  expect(registeredWorkflow(id, workflowTest(id, true), suite)).toBe(false);
});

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

test("editing any write or changing its access must close its legacy gap", () => {
  const ordinary = "| `matters.archive` | write |";
  const destructive = ordinary.replace("write", "write, destructive");
  const check = (base: string, head: string, paths: string[]) =>
    missingEvidence({
      ...workflowScope(base, head, paths),
      previousFiles: new Set<string>(),
      enforce: () => false,
      source: () => undefined,
    });
  for (const access of [ordinary, destructive]) {
    expect(
      check(access, access, [
        "apps/api/src/handlers/workspaces/archive.test.ts",
        "apps/api/src/handlers/contacts/archive.ts",
      ]),
    ).toEqual([]);
    expect(
      check(access, access, ["apps/api/src/handlers/workspaces/archive.ts"]),
    ).toHaveLength(1);
  }
  expect(check(ordinary, destructive, [])).toHaveLength(1);
  expect(check(destructive, ordinary, [])).toHaveLength(1);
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
    valid.replace(
      "await verify(fixture);",
      "if (enabled) await verify(fixture);",
    ),
    valid.replace(
      "await verify(fixture);",
      "const later = async () => { await verify(fixture); };",
    ),
    `${valid}test.only("other", () => {});`,
  ]) {
    expect(registeredWorkflow(id, file, source)).toBe(false);
  }
});

const gated = `
import archive from "@/api/handlers/workspaces/archive";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { withClients } from "@/api/tests/helpers/client";
testPostgresWriteWorkflow(archive, "archive a matter", async (verify, url) => {
  await withClients(url, async fixture => { await verify(fixture); });
}, "STELLA_RUN_POSTGRES_TESTS");
`;

test("Postgres registrations verify inside the supplied database scope", () => {
  const path = workflowTest(id, true);
  expect(registeredWorkflow(id, path, gated)).toBe(true);
  for (const invalid of [
    gated.replace(', "STELLA_RUN_POSTGRES_TESTS"', ""),
    gated.replace("(verify, url)", "verify"),
    gated.replace("withClients(url,", "withClients(unrelated,"),
    gated.replace("async fixture", "async verify"),
    gated.replace("await withClients", "void withClients"),
    gated.replace(
      "await withClients(url, async fixture => { await verify(fixture); });",
      "await verify(fixture);",
    ),
  ]) {
    expect(registeredWorkflow(id, path, invalid)).toBe(false);
  }
  const step = "await verify(fixture);";
  for (const body of [
    `try { await withRows(url, async rows => { ${step} }); } finally { await cleanup(); }`,
    `{ ${step} }`,
    `return ${step}`,
    `const done = ${step}`,
    `try { await seed(); } finally { ${step} }`,
  ]) {
    expect(
      registeredWorkflow(
        id,
        path,
        gated.replace(step, () => body),
      ),
    ).toBe(true);
  }
  for (const body of [
    "",
    "await seedOnly(); /* await verify(fixture); */",
    "verify(fixture);",
    "await verify();",
    `if (enabled) { ${step} }`,
    `return; ${step}`,
    `{ return; } ${step}`,
    `try { return; } finally { await cleanup(); } ${step}`,
    `try { await seed(); } finally { throw failure; } ${step}`,
    `const later = async () => { ${step} };`,
    `void withRows(url, async rows => { ${step} });`,
    `try { await seed(); } catch { ${step} }`,
    `for (const row of rows) { ${step} }`,
    step.repeat(2),
  ]) {
    expect(
      registeredWorkflow(
        id,
        path,
        gated.replace(step, () => body),
      ),
    ).toBe(false);
  }
  expect(
    registeredWorkflow(id, path, gated.replace("TESTS", "\\u0054ESTS")),
  ).toBe(false);
  expect(registeredWorkflow(id, path, valid)).toBe(false);
});

test("new gaps, deleted tests and weakened registrations fail while legacy gaps may shrink", () => {
  const current = {
    required: new Set<string>(),
    requirePostgres: new Set<string>(),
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

test("an ordinary registration cannot replace enrolled Postgres coverage", () => {
  const postgres = workflowTest(id, true);
  const regular = {
    required: new Set<string>(),
    requirePostgres: new Set<string>(),
    previous: new Set([id]),
    writes: [id],
    enforce: () => true,
  };
  const source = (path: string) => (path === file ? valid : undefined);
  const enrolled = { ...regular, previousFiles: new Set([postgres]), source };
  expect(missingEvidence(enrolled)).toEqual([
    `${id}: preserve Postgres readback in ${postgres}`,
  ]);
  const both = (path: string) => (path === postgres ? gated : source(path));
  expect(missingEvidence({ ...enrolled, source: both })).toEqual([]);
  expect(
    missingEvidence({
      ...regular,
      previousFiles: new Set([file]),
      source: (path) => (path === postgres ? gated : undefined),
    }),
  ).toEqual([]);
});

test("removing an outcome together with its evidence cannot lower the browser floor", () => {
  const base = [
    'const CORE_WORKFLOW = { ...area.tags }; tag.startsWith("@core-");',
    '/* @core-comment */ const tags = { edit: "@core-edit" };',
    `const tags = { close: "@core-close", merge: "@core-merge" };
     export const area = { tags, covers: {
       [tags.close]: { screens: ["/close", "/close/$id"], queues: ["closing"] },
       [tags.merge]: { queues: ["merging"] },
     } };`,
  ];
  const check = (
    current: readonly string[],
    options: Partial<Parameters<typeof missingBrowserOutcomes>[0]> = {},
  ) =>
    missingBrowserOutcomes({
      baseSources: base,
      current,
      retired: [],
      screens: new Set(["/edit"]),
      ...options,
    });
  const kept = ["@core-edit", "@core-merge"];
  expect(check([...kept, "@core-new"])).toEqual([
    "Restore browser outcome @core-close",
  ]);
  expect(check([...kept, "@core-close", "@core-new"])).toEqual([]);
  expect(() => check([], { baseSources: [""] })).toThrow("No core");

  // Retired with its screens: that outcome alone, and only once all are gone.
  const retired = [{ tag: "@core-close", reason: "Closing was removed." }];
  expect(check(kept, { retired })).toEqual([]);
  expect(check(["@core-merge"], { retired })).toEqual([
    "Restore browser outcome @core-edit",
  ]);
  expect(
    check(kept, { retired, screens: new Set(["/edit", "/close/$id"]) }),
  ).toEqual(["Restore browser outcome @core-close"]);
  // An outcome with no screen of its own cannot show that its page is gone.
  expect(
    check(["@core-edit", "@core-close"], {
      retired: [{ tag: "@core-merge", reason: "Merging was removed." }],
    }),
  ).toEqual(["Restore browser outcome @core-merge"]);
});

test("model inventory retains indirect work, links background actions and ignores test fixtures", () => {
  const { actions: rows, unresolved } = modelActionInventory(
    ["worker.ts", "panel.ts", "chat.ts", "fake.test.ts"],
    (path) =>
      path === "worker.ts"
        ? 'const job = {actionKind: "document-reviews.background", label:"templates.prefill"}; const queued = { actionKind: QUEUED_ACTION_KIND.extraction };\nconst dynamic = { actionKind };\nconst delegated = {actionKind: opts.actionKind};'
        : 'const start = {actionKind: "document-reviews.start"}; // "templates.prefill"',
  );
  expect(
    rows.filter(({ parent }) => parent === "document-reviews.start"),
  ).toEqual([
    {
      kind: "document-reviews.start",
      parent: "document-reviews.start",
      references: ["chat.ts", "panel.ts"],
    },
    {
      kind: "document-reviews.background",
      parent: "document-reviews.start",
      references: ["worker.ts"],
    },
  ]);
  expect(
    rows.find(({ kind }) => kind === "templates.prefill")?.references,
  ).toEqual([]);
  expect(
    rows.find(({ kind }) => kind === "workflow.start")?.references,
  ).toEqual(["worker.ts"]);
  expect(unresolved).toEqual(["worker.ts:2", "worker.ts:3"]);
  expect(rows.some(({ kind }) => kind === "mcp.data/call")).toBe(false);
});

test("the inventory credits only the registered workflow tiers for each write", () => {
  const postgres = workflowTest(id, true);
  const sources = new Map([
    [file, valid],
    [postgres, gated],
  ]);
  const rows = () => writeInventory([id], (path) => sources.get(path));
  expect(rows()).toMatchObject([{ found: [file, postgres], invalid: [] }]);
  sources.set(postgres, gated.replace("await verify", "void verify"));
  expect(rows()).toMatchObject([{ found: [file], invalid: [postgres] }]);
  sources.set(file, valid.replace("workspaces/archive", "tasks/archive"));
  expect(rows()).toMatchObject([{ found: [], invalid: [file, postgres] }]);
  sources.clear();
  expect(rows()).toMatchObject([{ found: [], invalid: [] }]);
});

test("delegated writes follow runtime imports across the library alias and relative paths", () => {
  const catalog = [
    "tasks.update",
    "rates.update",
    "rates.delete",
    "rates.create",
  ]
    .map((name) => `| \`${name}\` | write |`)
    .join("\n");
  const task = "apps/api/src/lib/tasks/update-task.ts";
  const lock = "apps/api/src/handlers/rates/rate-table-lock.ts";
  const scope = workflowScope(catalog, catalog, [task, lock]);
  expect(scope.consumers).toEqual(
    new Map([
      [task, new Set(["tasks.update"])],
      [lock, new Set(["rates.update", "rates.delete"])],
    ]),
  );
  expect(
    missingEvidence({
      ...scope,
      previousFiles: new Set<string>(),
      source: () => undefined,
      enforce: () => false,
    }),
  ).toHaveLength(2);
});

test("each changed helper needs its own caller and rechecks every enrolled caller", () => {
  const second = "tasks.create";
  const third = "rates.create";
  const writes = [id, second, third];
  const shared = new Map([["shared.ts", new Set([id, second])]]);
  const snapshot = {
    consumers: shared,
    writes,
    previous: new Set(writes),
    required: new Set<string>(),
    requirePostgres: new Set<string>(),
    previousFiles: new Set([file]),
    source: (path: string) => (path === file ? valid : undefined),
    enforce: () => false,
  };
  expect(missingEvidence(snapshot)).toEqual([]);
  expect(
    missingEvidence({
      ...snapshot,
      source: (path: string) => (path === file ? "// detached" : undefined),
    }),
  ).toHaveLength(1);
  shared.set("other.ts", new Set([second, third]));
  expect(missingEvidence(snapshot)).toEqual([
    "other.ts: add a workflow for an importing write: rates.create, tasks.create",
  ]);
});

test("new and reclassified destructive writes require database readback even with a valid ordinary test", () => {
  const ordinary = "| `matters.archive` | write |";
  const destructive = ordinary.replace("write", "write, destructive");
  const other = "| `tasks.create` | write |";
  for (const base of [other, ordinary]) {
    const scope = workflowScope(base, destructive, []);
    const inventory = {
      ...scope,
      previousFiles: new Set([file]),
      enforce: () => false,
    };
    expect(
      missingEvidence({
        ...inventory,
        source: (path) => (path === file ? valid : undefined),
      }),
    ).toEqual([
      `${id}: require Postgres readback in ${workflowTest(id, true)}`,
    ]);
    expect(
      missingEvidence({
        ...inventory,
        source: (path) => (path === workflowTest(id, true) ? gated : undefined),
      }),
    ).toEqual([]);
  }
});

test("new, reclassified and edited updates need readback, untouched legacy updates can wait", () => {
  const update = "entities.versions.label.update";
  const handler = "entities/versions/label/update";
  const catalog = `| \`${update}\` | write |`;
  const existing = valid.replace("workspaces/archive", () => handler);
  const check = (base: string, paths: string[]) =>
    missingEvidence({
      ...workflowScope(base, catalog, paths),
      previousFiles: new Set([workflowTest(update)]),
      enforce: () => false,
      source: (path) => (path === workflowTest(update) ? existing : undefined),
    });
  expect(check(catalog, [])).toEqual([]);
  const failure = [
    `${update}: require Postgres readback in ${workflowTest(update, true)}`,
  ];
  expect(check("| `tasks.create` | write |", [])).toEqual(failure);
  expect(check(catalog.replace("write", "write, destructive"), [])).toEqual(
    failure,
  );
  expect(check(catalog, [`apps/api/src/handlers/${handler}.ts`])).toEqual(
    failure,
  );
});

test("a different write cannot stand in for an update using the same helper", () => {
  const update = "tasks.update";
  const helper = "shared.ts";
  const scope = {
    ...workflowScope(
      "| `tasks.update` | write |",
      "| `tasks.update` | write |",
      [],
    ),
    consumers: new Map([[helper, new Set([id, update])]]),
    writes: [id, update],
    previousFiles: new Set<string>(),
    enforce: () => true,
  };
  const source = (path: string) =>
    path === workflowTest(id, true) ? gated : undefined;
  expect(missingEvidence({ ...scope, source })).toEqual([
    "shared.ts: require Postgres readback for an importing update: tasks.update",
  ]);
  expect(
    missingEvidence({
      ...scope,
      source: (path) =>
        path === workflowTest(update, true)
          ? gated.replace("workspaces/archive", "tasks/update")
          : source(path),
    }),
  ).toEqual([]);
});

test("Expo entry links bind parameters and index screens without inferring navigation", () => {
  const screens = [
    "apps/mobile/src/app/matter/[id]/index.tsx",
    "apps/mobile/src/app/matter/new.tsx",
    "apps/mobile/src/app/(tabs)/tasks.tsx",
    "apps/mobile/src/app/thread/[id].tsx",
  ];
  const flow = `appId: app.stll.mobile.dev
---
- openLink: "app.stll.dev:///matter/\${MATTER}?tab=files"
- openLink: "app.stll.dev:///matter/\${MATTER}"
- openLink: "app.stll.dev:///tasks"
- openLink: "https://example.com/thread/\${ID}"
- tapOn: "New matter"`;
  const rows = expoInventory(screens, ["first.yaml", "second.yaml"], (path) =>
    path === "first.yaml" ? flow : flow.replaceAll("/tasks", "/matter/new"),
  );
  expect(rows.map(({ flows }) => flows)).toEqual([
    ["first.yaml", "second.yaml"],
    ["second.yaml"],
    ["first.yaml"],
    [],
  ]);
});

// Every section panics when its source yields nothing, so building the report
// from the repository notices a source that moved.
test("the detailed report covers the repository's surfaces and every desktop window", () => {
  const report = workflowInventory(true);
  const windows = report
    .split("\n## ")
    .find((section) => section.startsWith("Desktop named windows"));
  expect(windows?.match(/^- .+$/gmu)?.join("\n")).toBe(
    NAMED_WINDOWS.map((label) => `- ${label}`).join("\n"),
  );
});
