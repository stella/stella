import { expect, test } from "bun:test";
import { pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";

import {
  CHAT_TURNS_ORG_RUN_ID_UIDX,
  onlineIndexColumnTarget,
  onlineUniqueIndexTarget,
} from "../apps/api/src/db/online-unique-indexes";
import {
  checkOnlineIndexDependencySource,
  moduleImportName,
  PENDING_INDEX_DEPENDENCY_REASON,
  pendingStepModules,
  readPendingStepGraph,
  resolveModuleImports,
} from "./check-online-index-dependencies";

const index = {
  name: "chat_turns_org_run_id_uidx",
  definitionBody: "ON public.chat_turns USING btree (organization_id, run_id)",
  introducedBy: "20261017000000_latest",
  tableName: "chat_turns",
};
const check = async (source: string, introducedBy = index.introducedBy) =>
  await checkOnlineIndexDependencySource({
    file: "apps/api/src/handlers/example.ts",
    source,
    indexes: [{ ...index, introducedBy }],
    newestMigration: "20261017000000_latest",
  });

test("rejects a dependency through an aliased newest index constant", async () => {
  const findings = await check(
    'import { CHAT_TURNS_ORG_RUN_ID_UIDX as RUN_INDEX } from "../db/online-unique-indexes"; query.onConflictDoUpdate({ target: onlineUniqueIndexTarget(RUN_INDEX), set: row });',
  );
  expect(findings.map(({ reason }) => reason)).toEqual([
    "depends on newest migration 20261017000000_latest",
  ]);
});

test.each([
  "query.onConflictDoUpdate({ target: [chatTurns.organizationId, chatTurns.runId], set: row });",
  "query.onConflictDoNothing({ target: [chatTurns.runId, chatTurns.organizationId] });",
  'await query(sql`INSERT INTO chat_turns VALUES (1) ON CONFLICT ("organization_id", run_id) DO NOTHING`);',
])("rejects unbound conflict columns: %s", async (source) => {
  expect((await check(source)).map(({ name }) => name)).toEqual([index.name]);
});

test("permits older named conflict targets", async () => {
  expect(
    await check(
      "query.onConflictDoUpdate({ target: onlineUniqueIndexTarget(CHAT_TURNS_ORG_RUN_ID_UIDX), set: row });",
      "20261016000000_prior",
    ),
  ).toEqual([]);
});

test("rejects raw names of older unique steps", async () => {
  expect(
    (
      await check(
        'error.constraint_name === "chat_turns_org_run_id_uidx"',
        "20261016000000_prior",
      )
    ).at(0)?.reason,
  ).toBe("raw index name; use the exported index constant");
});

test("scopes matching columns to the target table", async () => {
  expect(
    await check(
      "query.onConflictDoUpdate({ target: [otherTable.organizationId, otherTable.runId], set: row });",
    ),
  ).toEqual([]);
});

test("detects namespace dependencies in schema modules too", async () => {
  const findings = await checkOnlineIndexDependencySource({
    file: "apps/api/src/db/schema/example.ts",
    source: "uniqueIndex(names.CHAT_TURNS_ORG_RUN_ID_UIDX)",
    indexes: [index],
    newestMigration: index.introducedBy,
  });
  expect(findings.at(0)?.reason).toBe(
    `depends on newest migration ${index.introducedBy}`,
  );
});

test("refuses a dependency on an index its entry still leaves pending", async () => {
  const findings = await checkOnlineIndexDependencySource({
    file: "apps/api/src/handlers/example.ts",
    source:
      'import { CHAT_TURNS_ORG_RUN_ID_UIDX } from "../db/online-unique-indexes"; query.onConflictDoNothing({ target: onlineUniqueIndexTarget(CHAT_TURNS_ORG_RUN_ID_UIDX) });',
    indexes: [{ ...index, introducedBy: "20261001000000_older" }],
    newestMigration: "20261017000000_latest",
    pendingIndexes: new Set([index.name]),
  });
  expect(findings.map(({ reason }) => reason)).toEqual([
    PENDING_INDEX_DEPENDENCY_REASON,
  ]);
});

test("detects nested expression conflict targets", async () => {
  const expressionIndex = {
    ...index,
    definitionBody:
      "ON public.chat_turns USING btree (organization_id, lower((content ->> 'key'::text)))",
  };
  const findings = await checkOnlineIndexDependencySource({
    file: "apps/api/src/handlers/example.ts",
    source:
      "query(sql`INSERT INTO chat_turns VALUES (1) ON CONFLICT (organization_id, lower((content ->> 'key'::text))) DO NOTHING`)",
    indexes: [expressionIndex],
    newestMigration: index.introducedBy,
  });
  expect(findings.at(0)?.name).toBe(index.name);
});

test("named conflict targets render the same column inference with Drizzle", () => {
  const table = pgTable("chat_turns", {
    organizationId: text("organization_id"),
    runId: text("run_id"),
  });
  const db = drizzle(async () => ({ rows: [] }));
  const original = db
    .insert(table)
    .values({ organizationId: "organization", runId: "run" })
    .onConflictDoNothing({ target: [table.organizationId, table.runId] })
    .toSQL();
  const named = db
    .insert(table)
    .values({ organizationId: "organization", runId: "run" })
    .onConflictDoNothing({
      target: onlineUniqueIndexTarget(CHAT_TURNS_ORG_RUN_ID_UIDX, table),
    })
    .toSQL();
  expect(named).toEqual(original);
});

test("keeps the full nested expression target", () => {
  expect(
    onlineIndexColumnTarget(
      "ON public.templates USING btree (organization_id, ((origin ->> 'packId'::text)), ((origin ->> 'slug'::text))) WHERE (origin_type = 'bundled-pack'::text)",
    ),
  ).toBe(
    "organization_id, ((origin ->> 'packId'::text)), ((origin ->> 'slug'::text))",
  );
});

test.each([
  'uniqueIndex("chat_turns_org_run_id_uidx").on(chatTurns.organizationId, chatTurns.runId)',
  'p.uniqueIndex("chat_turns_org_run_id_uidx").on(chatTurns.organizationId, chatTurns.runId)',
  'p.unique("chat_turns_org_run_id_uidx").on(chatTurns.organizationId, chatTurns.runId)',
  'namespace.uniqueIndex("chat_turns_org_run_id_uidx").on(chatTurns.organizationId, chatTurns.runId)',
  'schemaPg.unique("chat_turns_org_run_id_uidx").on(chatTurns.organizationId, chatTurns.runId)',
  'defineUnique("chat_turns_org_run_id_uidx").on(chatTurns.organizationId, chatTurns.runId)',
  'export const ACTIVE_INDEX = "chat_turns_org_run_id_uidx"; p.uniqueIndex(ACTIVE_INDEX).on(chatTurns.organizationId, chatTurns.runId)',
])(
  "schema index declarations do not consume index readiness: %s",
  async (source) => {
    expect(
      await checkOnlineIndexDependencySource({
        file: "apps/api/src/db/schema/example.ts",
        source: `import { uniqueIndex, unique as defineUnique } from "drizzle-orm/pg-core"; import * as namespace from "drizzle-orm/pg-core"; import { p } from "./common"; import { p as schemaPg } from "@/api/db/schema/common";\n${source}`,
        indexes: [index],
        newestMigration: index.introducedBy,
      }),
    ).toEqual([]);
    expect(
      (
        await check('error.constraint_name === "chat_turns_org_run_id_uidx"')
      ).at(0)?.name,
    ).toBe(index.name);
  },
);

test.each([
  'p.uniqueIndex("chat_turns_org_run_id_uidx"); error.constraint_name === "chat_turns_org_run_id_uidx"',
])(
  "schema modules retain runtime dependency enforcement: %s",
  async (source) => {
    const findings = await checkOnlineIndexDependencySource({
      file: "apps/api/src/db/schema/example.ts",
      source: `import { p } from "./common";\n${source}`,
      indexes: [index],
      newestMigration: index.introducedBy,
    });
    expect(findings.map(({ name }) => name)).toEqual([index.name]);
    expect(findings.some(({ reason }) => reason.startsWith("raw "))).toBe(true);
  },
);

test.each([
  "error.constraint_name === ACTIVE_INDEX",
  "query.onConflictDoNothing({ target: [chatTurns.organizationId, chatTurns.runId] })",
])(
  "a declaration binding does not hide its runtime use: %s",
  async (runtime) => {
    const findings = await checkOnlineIndexDependencySource({
      file: "apps/api/src/db/schema/example.ts",
      source: `import { p } from "./common";\nexport const ACTIVE_INDEX = "chat_turns_org_run_id_uidx";\np.uniqueIndex(ACTIVE_INDEX);\n${runtime}`,
      indexes: [index],
      newestMigration: index.introducedBy,
    });
    expect(findings.map(({ line }) => line)).toEqual([4]);
    expect(findings.at(0)?.reason).toMatch(/^raw /u);
  },
);

test.each([
  'other.uniqueIndex("chat_turns_org_run_id_uidx")',
  'other.unique("chat_turns_org_run_id_uidx")',
  'uniqueIndex("chat_turns_org_run_id_uidx")',
  'import { p } from "./common"; const run = (p) => p.uniqueIndex("chat_turns_org_run_id_uidx")',
  'import { uniqueIndex } from "drizzle-orm/pg-core"; const run = (uniqueIndex) => uniqueIndex("chat_turns_org_run_id_uidx")',
  'import * as pg from "drizzle-orm/pg-core"; const run = (pg) => pg.unique("chat_turns_org_run_id_uidx")',
  'import { p } from "./other"; p.uniqueIndex("chat_turns_org_run_id_uidx")',
])(
  "unbound or shadowed builders remain runtime dependencies: %s",
  async (source) => {
    expect((await check(source)).at(0)?.reason).toBe(
      "raw index name; use the exported index constant",
    );
  },
);

test("a shadowed declaration binding does not authorize a runtime name initializer", async () => {
  const findings = await checkOnlineIndexDependencySource({
    file: "apps/api/src/db/schema/example.ts",
    source: `import { p } from "./common";
export const ACTIVE_INDEX = "chat_turns_org_run_id_uidx";
const build = (ACTIVE_INDEX) => p.uniqueIndex(ACTIVE_INDEX);
error.constraint_name === ACTIVE_INDEX;`,
    indexes: [index],
    newestMigration: index.introducedBy,
  });
  expect(findings.map(({ line }) => line)).toEqual([2]);
});

test("entry modules require exported constants for unique index dependencies", async () => {
  const source = `export default { type: "replacements", values: [{ replacementNames: ["${index.name}"] }] };`;
  const options = {
    file: "apps/api/src/db/online-migration-entries/replacements-example.ts",
    indexes: [{ ...index, introducedBy: "20261016000000_prior" }],
    newestMigration: index.introducedBy,
  };
  expect(
    (await checkOnlineIndexDependencySource({ ...options, source })).map(
      ({ reason }) => reason,
    ),
  ).toEqual(["raw index name; use the exported index constant"]);
  const named = source.replace(
    `"${index.name}"`,
    "ONLINE_UNIQUE_INDEX_NAMES.CHAT_TURNS_ORG_RUN_ID_UIDX",
  );
  expect(named).not.toBe(source);
  expect(
    await checkOnlineIndexDependencySource({ ...options, source: named }),
  ).toEqual([]);
});

test("a module only pending steps after the indexes phase run may depend on a pending newest index", async () => {
  const options = {
    file: "apps/api/src/db/example-repair.ts",
    source:
      'import { ONLINE_UNIQUE_INDEX_NAMES } from "./online-unique-indexes"; const key = ONLINE_UNIQUE_INDEX_NAMES.CHAT_TURNS_ORG_RUN_ID_UIDX;',
    indexes: [index],
    newestMigration: index.introducedBy,
    pendingIndexes: new Set([index.name]),
  };
  expect(
    (await checkOnlineIndexDependencySource(options)).map(
      ({ reason }) => reason,
    ),
  ).toEqual([
    `depends on newest migration ${index.introducedBy}`,
    PENDING_INDEX_DEPENDENCY_REASON,
  ]);
  expect(
    await checkOnlineIndexDependencySource({
      ...options,
      pendingStepModule: true,
    }),
  ).toEqual([]);
  // Raw names stay refused everywhere.
  expect(
    (
      await checkOnlineIndexDependencySource({
        ...options,
        source: `const key = "${index.name}";`,
        pendingStepModule: true,
      })
    ).map(({ reason }) => reason),
  ).toEqual(["raw index name; use the exported index constant"]);
});

const STEP_ENTRY =
  "apps/api/src/db/online-migration-entries/repairs-example.ts";
const STEP_IMPORTS = new Map([
  [STEP_ENTRY, ["apps/api/src/db/step-only.ts", "apps/api/src/db/shared.ts"]],
  ["apps/api/src/db/step-only.ts", ["apps/api/src/db/step-helper.ts"]],
  ["apps/api/src/db/step-only.test.ts", ["apps/api/src/db/step-only.ts"]],
  ["apps/api/src/handlers/live.ts", ["apps/api/src/db/shared.ts"]],
  [
    "apps/api/src/db/online-migration-entries.gen.ts",
    [STEP_ENTRY, "apps/api/src/db/online-migration-entries/indexes-example.ts"],
  ],
]);

test("pending step modules are the pending entries and what only they import", () => {
  const modules = pendingStepModules({
    imports: STEP_IMPORTS,
    pendingStepEntries: new Set([STEP_ENTRY]),
    // Each module is named by its importers and its tests only.
    namedBy: (module) =>
      [...STEP_IMPORTS]
        .filter(([, targets]) => targets.includes(module))
        .map(([file]) => file),
  });
  expect([...modules].toSorted()).toEqual([
    "apps/api/src/db/online-migration-entries/repairs-example.ts",
    "apps/api/src/db/step-helper.ts",
    "apps/api/src/db/step-only.ts",
  ]);
});

test("a module named outside the import graph is not a pending step module, nor what only it imports", () => {
  const modules = pendingStepModules({
    imports: STEP_IMPORTS,
    pendingStepEntries: new Set([STEP_ENTRY]),
    namedBy: (module) =>
      module === "apps/api/src/db/step-only.ts"
        ? [
            STEP_ENTRY,
            "apps/api/src/db/step-only.test.ts",
            // A script the graph of apps/api/src cannot resolve.
            "apps/api/scripts/report-steps.ts",
          ]
        : [],
  });
  expect([...modules]).toEqual([STEP_ENTRY]);
});

test("an import names a module by its file stem, or by its folder for an index", () => {
  expect(moduleImportName("apps/api/src/db/library-usage-org-keys.ts")).toBe(
    "library-usage-org-keys",
  );
  expect(moduleImportName("apps/api/src/db/schema/index.ts")).toBe("schema");
});

// The real graph, read the way the check reads it.
// timeout: parsing every API source and searching the repository outlasts the default budget.
test("the library item organization keys module is consumed by its pending entries alone", () => {
  const { imports, stepModules } = readPendingStepGraph();
  const keys = "apps/api/src/db/library-usage-org-keys.ts";
  const importers = [...imports]
    .filter(
      ([file, targets]) =>
        !/\.test\.tsx?$/u.test(file) && targets.includes(keys),
    )
    .map(([file]) => file)
    .toSorted();
  expect(importers).toEqual([
    "apps/api/src/db/online-migration-entries/constraints-library-usage-organization-keys.ts",
    "apps/api/src/db/online-migration-entries/repairs-library-usage-organization-keys.ts",
  ]);
  expect(stepModules.has(keys)).toBe(true);
  // The use writer is live code: it is no importer, nor a step module.
  const writer = "apps/api/src/lib/templates/library-usage/record.ts";
  expect(imports.has(writer)).toBe(true);
  expect(imports.get(writer)).not.toContain(keys);
  expect(stepModules.has(writer)).toBe(false);
}, 60_000);

test("module imports resolve relative and api alias paths among the sources", () => {
  const files = new Set([
    "apps/api/src/db/online-ddl.ts",
    "apps/api/src/lib/type-guards.ts",
    "apps/api/src/db/schema/index.ts",
  ]);
  expect(
    resolveModuleImports(
      "apps/api/src/db/example.ts",
      'import { a } from "./online-ddl"; import type { b } from "@/api/lib/type-guards"; export * from "./schema"; import c from "drizzle-orm";',
      files,
    ),
  ).toEqual([
    "apps/api/src/db/online-ddl.ts",
    "apps/api/src/lib/type-guards.ts",
    "apps/api/src/db/schema/index.ts",
  ]);
});
