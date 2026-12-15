import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { incomingDocketColumns } from "../apps/api/src/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { STATUS_TRANSITION_OWNERSHIP } from "./ownership";
import {
  assessMeasurements,
  openSourceTree,
  RATCHET_METRICS,
  scanTree,
} from "./ratchet";
import {
  COLUMN_BUILDERS,
  countUnmanagedTransitionSpecs,
  replayWriteSetColumns,
  statusWriteCalls,
  unmanagedTransitionTables,
} from "./status-write-shapes";

const columns = STATUS_TRANSITION_OWNERSHIP.enforcement.columns;
const measure = (content: string) =>
  statusWriteCalls({ content, file: "writer.ts", columns }).length;

describe("lifecycle write shapes", () => {
  test("import forms cannot hide opaque lifecycle table handles", () => {
    for (const declaration of [
      'import rows from "./table-facade";',
      'import rows, { other } from "./table-facade";',
      'import { table as rows } from "./table-facade";',
      'import rows = require("./table-facade");',
      "import rows = facade.table;",
    ]) {
      for (const [table, keys] of Object.entries(columns)) {
        for (const key of keys) {
          const content = `${declaration}\nconst handle = rows; db.update(handle).set({ ${key}: "running" });`;
          expect({ declaration, table, key, count: measure(content) }).toEqual({
            declaration,
            table,
            key,
            count: 1,
          });
        }
      }
    }
  });
  test("the syntactic class covers every declared lifecycle column and each static property spelling", () => {
    for (const [table, keys] of Object.entries(columns)) {
      for (const key of keys) {
        for (const spelling of [
          key,
          `"${key}"`,
          `["${key}"]`,
          `[\`${key}\`]`,
        ]) {
          expect(
            measure(
              `db.update(${table}).set({ ${spelling}: "running" }).where(eq(id));`,
            ),
          ).toBe(1);
        }
      }
    }
  });
  test("a caught value shadows a same-named binding of an unrelated table", () => {
    for (const key of Object.values(columns).flat()) {
      const content = `const handle = unrelatedTable;\ntry { run(); } catch (handle) { db.update(handle).set({ ${key}: "running" }); }`;
      expect(measure(content)).toBe(1);
    }
  });

  test("comments, strings, inserts and unrelated table or column writes are not updates", () => {
    expect(
      measure(
        'const text = "db.update(flowRuns).set({ status: running })"; // db.update(flowRuns).set({status: "running"})\ndb.insert(flowRuns).values({ status: "running" }); db.update(users).set({ status: "active" }); db.update(flowRuns).set({ label: "Running" });',
      ),
    ).toBe(0);
  });
  test("optional and computed method calls are still writes", () => {
    expect(
      measure(
        'db?.update(flowRuns)?.set({ status: "running" }); db["update"](flowRuns)["set"]({ status: "failed" });',
      ),
    ).toBe(2);
  });
  test("opaque table/payload handles, conflict writes and explicit payload mutations are measured", () => {
    for (const content of [
      'function apply(table) { db.update(table).set({ status: "running" }); }',
      'import { rows } from "./table-facade"; db.update(rows).set({ status: "running" });',
      'db.insert(flowRuns).values(row).onConflictDoUpdate({ target: flowRuns.id, set: { status: "running" } });',
      'db.update(flowRuns).set(flag ? { status: "running" } : { label: "done" });',
      'db.update(flowRuns).set({ ...(flag && { status: "running" }) });',
      "db.update(flowRuns).set({ ...opaque });",
      "db.update(flowRuns).set(makePatch());",
      'const patch = {}; patch.status = "running"; db.update(flowRuns).set(patch);',
      'const patch = {}; const alias = patch; alias["status"] = "running"; db.update(flowRuns).set(patch);',
      'let patch = {}; patch = { status: "running" }; db.update(flowRuns).set(patch);',
      'const patch = {}; Object.assign(patch, { status: "running" }); db.update(flowRuns).set(patch);',
      'const patch = {}; Reflect.set(patch, key, "running"); db.update(flowRuns).set(patch);',
    ]) {
      expect({ content, count: measure(content) }).toEqual({
        content,
        count: 1,
      });
    }
  });
  test("static SQL lifecycle updates are measured through quoted names, SQL aliases and tuple assignments", () => {
    for (const content of [
      `tx.execute(sql\`UPDATE flow_runs SET status = \${value} WHERE id = \${id}\`);`,
      `tx.execute(sql\`UPDATE \${flowRuns} SET \${flowRuns.status} = \${value}\`);`,
      `tx.execute(raw\`UPDATE "flow_runs" SET "status" = \${value}\`);`,
      "tx.execute(sql.raw(\"UPDATE flow_runs SET updated_at = now(), status = 'running' WHERE id = 'job'\"));",
      `tx.execute(sql\`UPDATE unknown_table SET item_status = \${value}\`);`,
      `tx.execute(sql\`UPDATE flow_runs SET (status, error) = (\${value}, NULL)\`);`,
      `tx.execute(sql\`UPDATE flow_runs SET ("status", "error") = (\${value}, NULL)\`);`,
      'tx.execute("UPDATE flow_runs " + "SET status = $1 WHERE id = $2");',
    ]) {
      expect({ content, count: measure(content) }).toEqual({
        content,
        count: 1,
      });
    }
    expect(
      measure(
        `tx.execute(sql\`UPDATE flow_runs SET error = \${value} WHERE status = 'running'\`); // UPDATE flow_runs SET status = running`,
      ),
    ).toBe(0);
  });
  test("external SQL builders and external payload mutation remain outside static inspection while visible statements count independently", () => {
    expect(
      measure(
        'import { decorate } from "external-mutator"; const patch = {}; decorate(patch); db.update(flowRuns).set(patch);',
      ),
    ).toBe(0);
    expect(
      measure(
        `tx.execute(sql\`UPDATE mapped_jobs SET lifecycle_code = \${next}\`);`,
      ),
    ).toBe(0);
    expect(
      measure(
        'import { buildUpdate } from "external-sql"; tx.execute(buildUpdate(table, values));',
      ),
    ).toBe(0);
    expect(
      measure(
        `tx.execute(sql\`UPDATE flow_runs SET status = \${first}; UPDATE flow_run_steps SET status = \${second}\`);`,
      ),
    ).toBe(2);
  });
  test("unmanaged reasons count as properties rather than occurrences of the word", () => {
    expect(
      countUnmanagedTransitionSpecs(
        'const unmanaged = "reason"; export const TRANSITIONS = { jobs: { unmanaged }, runs: { "unmanaged": "reason" }, other: defineTransitions(table, { done: [] }, { terminal: ["done"] }) }; // unmanaged',
      ),
    ).toBe(2);
  });
  test("unmanaged declarations retain actual table identities through object aliases and spreads", () => {
    expect(
      unmanagedTransitionTables(
        'const legacy = { unmanaged: "reason" }; const entries = { jobs: legacy, "runs": { ...legacy } }; export const TRANSITIONS = { ...entries, managed: defineTransitions(table, graph, options) } as const satisfies Specs;',
      ),
    ).toEqual(["jobs", "runs"]);
    expect(() =>
      unmanagedTransitionTables('export { TRANSITIONS } from "./elsewhere";'),
    ).toThrow("statically readable TRANSITIONS");
  });
  test("transition declarations read literal computed names and reject dynamic keys", () => {
    expect(
      unmanagedTransitionTables(
        'export const TRANSITIONS = { ["jobs"]: { [`unmanaged`]: "reason" } };',
      ),
    ).toEqual(["jobs"]);
    expect(() =>
      unmanagedTransitionTables(
        'const table = "jobs"; export const TRANSITIONS = { [table]: { unmanaged: "reason" } };',
      ),
    ).toThrow("Transition spec table keys must be static");
    expect(() =>
      unmanagedTransitionTables(
        'const unmanaged = "other"; export const TRANSITIONS = { jobs: { [unmanaged]: "reason" } };',
      ),
    ).toThrow("Transition spec option keys must be static");
  });
  test("transition option validation is independent of property order and spreads", () => {
    for (const options of [
      '{ unmanaged: "reason", [dynamic]: "value" }',
      '{ [dynamic]: "value", unmanaged: "reason" }',
      '{ ...legacy, [dynamic]: "value" }',
      '{ [dynamic]: "value", ...legacy }',
      '{ unmanaged: "reason", ...invalid }',
      '{ ...invalid, unmanaged: "reason" }',
      "{ ...legacy, ...invalid }",
      "{ ...invalid, ...legacy }",
    ]) {
      expect(() =>
        unmanagedTransitionTables(
          `const legacy = { unmanaged: "reason" }; const invalid = { [dynamic]: "value" }; export const TRANSITIONS = { jobs: ${options} };`,
        ),
      ).toThrow("Transition spec option keys must be static");
    }
  });
  test("scoped transition state columns enter direct-write enforcement from the canonical registry", () => {
    expect(columns["contacts"]).toContain("sanctionsMonitoringMode");
    expect(columns["organizationSettings"]).toContain(
      "sanctionsMonitoringMode",
    );
    expect(columns["sanctionsContactMatches"]).toEqual([
      "disposition",
      "state",
    ]);
    expect(columns["sanctionsContactScreenings"]).toContain("status");
    const guardedFields = [
      { table: "contacts", column: "sanctionsMonitoringMode" },
      { table: "organizationSettings", column: "sanctionsMonitoringMode" },
      { table: "sanctionsContactMatches", column: "disposition" },
    ] as const;
    for (const { table, column } of guardedFields) {
      expect(
        measure(`db.update(${table}).set({ ${column}: "changed" });`),
      ).toBe(1);
    }
    const registry = readFileSync(
      new URL("../apps/api/src/lib/db/transition-specs.ts", import.meta.url),
      "utf-8",
    );
    expect(
      unmanagedTransitionTables(registry).filter((table) =>
        [
          "contacts",
          "organizationSettings",
          "sanctionsContactMatches",
          "sanctionsContactScreenings",
        ].includes(table),
      ),
    ).toEqual([]);
  });
});

describe("lifecycle ratchets", () => {
  test("direct writes cannot be relocated or grow within an existing caller", () => {
    const metrics = RATCHET_METRICS.filter(
      ({ id }) => id === "direct-status-writes",
    );
    expect(metrics).toHaveLength(1);
    expect(metrics[0]?.growth).toBe("shrink-only");
    const baseline = {
      "direct-status-writes": { count: 2, files: { "apps/api/src/old.ts": 2 } },
    };
    for (const current of [
      {
        count: 2,
        files: { "apps/api/src/old.ts": 1, "apps/api/src/new.ts": 1 },
      },
      { count: 3, files: { "apps/api/src/old.ts": 3 } },
    ]) {
      expect(
        assessMeasurements({
          metrics,
          baseline,
          current: { "direct-status-writes": current },
        }).allowed,
      ).toBe(false);
    }
  });
  test("absent specs begin unmanaged, and declaring managed specs shrinks that debt", () => {
    const root = mkdtempSync(path.join(tmpdir(), "status-ratchet-"));
    const metrics = RATCHET_METRICS.filter(
      ({ id }) => id === "unmanaged-transition-specs",
    );
    expect(metrics).toHaveLength(1);
    expect(metrics[0]?.growth).toBe("shrink-only");
    try {
      const base = scanTree({ tree: openSourceTree(root), metrics }).snapshot;
      expect(base["unmanaged-transition-specs"]?.count).toBeGreaterThan(1);
      const file = path.join(root, "apps/api/src/lib/db/transition-specs.ts");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(
        file,
        'export const TRANSITIONS = { flowRuns: { unmanaged: "pending migration" } };',
      );
      const current = scanTree({
        tree: openSourceTree(root),
        metrics,
      }).snapshot;
      expect(current["unmanaged-transition-specs"]?.count).toBe(1);
      expect(current["unmanaged-transition-specs"]?.files).toEqual({
        "apps/api/src/lib/db/transition-specs.ts#flowRuns": 1,
      });
      expect(
        assessMeasurements({ metrics, baseline: base, current }).allowed,
      ).toBe(true);
      expect(
        assessMeasurements({ metrics, baseline: current, current: base })
          .allowed,
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("managing one table cannot fund reopening another or adding a new unmanaged entry", () => {
    const root = mkdtempSync(path.join(tmpdir(), "status-member-ratchet-"));
    const metrics = RATCHET_METRICS.filter(
      ({ id }) => id === "unmanaged-transition-specs",
    );
    const file = path.join(root, "apps/api/src/lib/db/transition-specs.ts");
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(
        file,
        'export const TRANSITIONS = { flowRuns: managedSpec, flowRunSteps: { unmanaged: "legacy" } };',
      );
      const baseline = scanTree({
        tree: openSourceTree(root),
        metrics,
      }).snapshot;
      for (const table of ["flowRuns", "newStatusTable"]) {
        writeFileSync(
          file,
          `export const TRANSITIONS = { flowRunSteps: managedSpec, ${table}: { unmanaged: "reason" } };`,
        );
        const current = scanTree({
          tree: openSourceTree(root),
          metrics,
        }).snapshot;
        expect(current["unmanaged-transition-specs"]?.count).toBe(
          baseline["unmanaged-transition-specs"]?.count,
        );
        const assessment = assessMeasurements({ metrics, baseline, current });
        expect(assessment.allowed).toBe(false);
        expect(assessment.diffs[0]?.regressedFiles).toEqual([
          {
            file: `apps/api/src/lib/db/transition-specs.ts#${table}`,
            from: 0,
            to: 1,
          },
        ]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("column builders", () => {
  const builder = COLUMN_BUILDERS.incomingDocketColumns;
  const imports = `import { incomingDocketColumns } from "${builder.source}"; import { caseLawDecisions } from "@/api/db/schema";`;
  const count = (body: string) => measure(`${imports} ${body}`);
  test("the docket builder returns exactly the columns read for it", () => {
    const read: string[] = [];
    expect(
      Object.keys(
        incomingDocketColumns((column) => {
          read.push(column);
          return sql.raw(column);
        }),
      ).toSorted(),
    ).toEqual([...builder.columns].toSorted());
    expect(read.toSorted()).toEqual([...builder.columns].toSorted());
  });
  test("a builder's spread is readable, and hides no lifecycle column beside it", () => {
    const set = (values: string) =>
      `db.update(caseLawDecisions).set({ ...incomingDocketColumns(column), ${values} });`;
    expect(count(set("court: row.court"))).toBe(0);
    expect(count(set('corpusMirrorStatus: "settled"'))).toBe(1);
    expect(count(set("...row"))).toBe(1);
  });
  test("a builder is known by its module, not its name", () => {
    const write =
      "db.update(caseLawDecisions).set({ ...incomingDocketColumns(column) });";
    expect(count(`function inner(incomingDocketColumns) { ${write} }`)).toBe(1);
    expect(
      measure(`${imports.replace(builder.source, "./elsewhere")} ${write}`),
    ).toBe(1);
  });
});

describe("immutable replay column plans", () => {
  const imports =
    'import { replayWrite as plan } from "@/api/lib/case-law/replay-write"; import { euCompletionControls as rows } from "@/api/db/schema";';
  const update = "db.update(rows).set(write.set).where(write.setWhere);";
  const count = (body: string) => measure(`${imports} ${body}`);
  test("literal SETs and coupled conflict plans retain lifecycle ownership", () => {
    expect(count(`const write = plan(rows, {cursor: value}); ${update}`)).toBe(
      0,
    );
    expect(count(`const write = plan(rows, {state: value}); ${update}`)).toBe(
      1,
    );
    expect(
      count(
        "const write = plan(rows, {cursor: value}); db.insert(rows).values(input).onConflictDoUpdate({...write});",
      ),
    ).toBe(0);
    expect(
      count(
        "const write = plan(rows, {state: value}); db.insert(rows).values(input).onConflictDoUpdate({...write});",
      ),
    ).toBe(1);
    expect(
      count(
        `const write = plan(rows, {cursor: value}, {modifiedAt: {column: rows.state, value}}); ${update}`,
      ),
    ).toBe(1);
  });
  test("opaque payloads and mutable or shadowed plans cannot conceal lifecycle columns", () => {
    for (const body of [
      `const write = plan(rows, payload); ${update}`,
      `const write = plan(rows, {...payload}); ${update}`,
      `const write = plan(rows, {[key]: value}); ${update}`,
      `const write = plan(rows, {get cursor(){return value;}}); ${update}`,
      `const write = plan(rows, {cursor: value}, options); ${update}`,
      `let write = plan(rows, {cursor: value}); ${update}`,
      `const write = plan(rows, {cursor: value}); write.set = payload; ${update}`,
      `const write = plan(rows, {cursor: value}); write.set.state = value; ${update}`,
      `const write = plan(rows, {cursor: value}); Object.assign(write.set, payload); ${update}`,
      `const write = plan(rows, {cursor: value}); mutate(write); ${update}`,
      `const write = plan(rows, {cursor: value}); const alias = write; ${update}`,
      `const write = plan(rows, {cursor: value}); function inner(write) { ${update} }`,
      `function inner(plan) { const write = plan(rows, {cursor: value}); ${update} }`,
      `const write = unknown(rows, {cursor: value}); ${update}`,
      `const write = plan(rows, {cursor: value}); write.setWhere.append(sql); ${update}`,
    ]) {
      expect({ body, count: count(body) }).toEqual({ body, count: 1 });
    }
  });
  test("effective columns include schema update hooks and explicit modification columns", () => {
    const content =
      'import {replayWrite as plan} from "@/api/lib/case-law/replay-write"; import {caseLawDecisions as rows} from "@/api/db/schema"; const write = plan(rows, {metadata: value}, {modifiedAt: {column: rows.observedAt, value}}); db.update(rows).set(write.set).where(write.setWhere);';
    expect([
      ...replayWriteSetColumns({ content, file: "writer.ts" }).values(),
    ]).toEqual([
      {
        table: "caseLawDecisions",
        columns: ["metadata", "observedAt", "updatedAt"],
        writtenColumns: ["metadata", "observedAt"],
      },
    ]);
    const facade = content.replace('"@/api/db/schema"', '"./other-schema"');
    expect(
      replayWriteSetColumns({ content: facade, file: "writer.ts" }).size,
    ).toBe(0);
  });
});

describe("source-ordered replay conflict columns", () => {
  const imports =
    'import {replayWrite as plan} from "@/api/lib/case-law/replay-write"; import {euCompletionControls as rows} from "@/api/db/schema"; const write = plan(rows, {cursor:value});';
  test("an overriding source cannot reuse an earlier plan's column proof", () => {
    for (const options of [
      "target:rows.id,...write,...{setWhere:value}",
      "target:rows.id,...write,...{set:{cursor:value}}",
      "target:rows.id,...write,...{...{setWhere:value}}",
      "target:rows.id,...write,setWhere:value",
      "target:rows.id,...write,set:{cursor:value}",
      "target:rows.id,...write,...{where:value}",
      "target:rows.id,...write,...{target:other}",
      "target:rows.id,...write,...opaque",
      "...opaque,target:rows.id,...write",
    ]) {
      const content = `${imports} db.insert(rows).values(input).onConflictDoUpdate({${options}});`;
      expect({ options, count: measure(content) }).toEqual({
        options,
        count: 1,
      });
    }
    expect(
      measure(
        `${imports} db.insert(rows).values(input).onConflictDoUpdate({target:rows.id,...write});`,
      ),
    ).toBe(0);
    expect(
      measure(
        `${imports} db.insert(rows).values(input).onConflictDoUpdate({target:rows.id,set:write.set,setWhere:write.setWhere});`,
      ),
    ).toBe(0);
  });
});
