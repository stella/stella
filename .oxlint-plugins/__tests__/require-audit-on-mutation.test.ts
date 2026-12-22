import { describe, expect, test } from "bun:test";

import { rewriteFixture } from "../../scripts/check-oxlint-fixture-counts.ts";
import { sourceLineNumber } from "../../scripts/source-line-number.ts";
import { lintSingleRule } from "./lint-single-rule";

const RULE = "require-audit-on-mutation";
const SOURCE_PATH = "apps/api/src/lib/sample-store.ts";

test("the fixture reports every declared mutation diagnostic", async () => {
  const fixturePath =
    ".oxlint-plugins/__fixtures__/require-audit-on-mutation.fixture.ts";
  const fixture = await Bun.file(
    new URL(
      "../__fixtures__/require-audit-on-mutation.fixture.ts",
      import.meta.url,
    ),
  ).text();
  const rewritten = rewriteFixture(fixturePath, fixture);
  expect(rewritten.problems).toEqual([]);
  const expected = [...rewritten.expected]
    .flatMap(([key, count]) => {
      if (!key.endsWith(`:${RULE}/${RULE}`)) {
        return [];
      }
      const line = Number(
        key
          .slice(fixturePath.length + 1)
          .split(":")
          .at(0),
      );
      return Array.from({ length: count }, () => line);
    })
    .toSorted((left, right) => left - right);
  expect(expected.length).toBeGreaterThan(0);
  expect(
    await lintSingleRule(RULE, rewritten.source, { sourcePath: SOURCE_PATH }),
  ).toEqual(expected);
});

test("replay executions use their resolved table and verb as the budget target", async () => {
  const replay = [
    'import * as replay from "@/api/lib/case-law/replay-write";',
    'import { caseLawReconciliationItems as items } from "@/api/db/schema";',
    "export const refresh = (executor: unknown, suppliedTable: unknown) => {",
    '  const statement = replay.replayRawWrite({ table: items, operation: { kind: "update" } });',
    "  const alias = statement;",
    '  alias["execute"](executor);',
    '  replay.replayRawWrite({ table: suppliedTable, operation: { kind: "update" } }).execute(executor);',
    "  const { execute: run } = statement;",
    "  run(executor);",
    "  const execute = statement.execute;",
    "  execute(executor);",
    "  const unrelated = { execute: (_executor: unknown) => undefined };",
    "  const fake = unrelated.execute;",
    "  fake(executor);",
    "};",
  ].join("\n");
  expect(
    await lintSingleRule(RULE, replay, {
      sourcePath: SOURCE_PATH,
      ruleOptionsForRoot: (root: string) => ({
        root,
        budgets: {
          [`${SOURCE_PATH}::refresh`]: {
            "update:caseLawReconciliationItems": 3,
          },
        },
      }),
    }),
  ).toEqual([7]);
});

test.each([
  "statement.execute.call(statement, executor)",
  "statement.execute.apply(statement, [executor])",
  "(0, statement.execute)(executor)",
  "replayRawWrite.call(null, options).execute(executor)",
  "replayRawWrite.apply(null, [options]).execute(executor)",
  "(0, replayRawWrite)(options).execute(executor)",
])(
  "audits an upsert invoked as %s and budgets it as an insert",
  async (write) => {
    const replay = [
      'import { replayRawWrite } from "@/api/lib/case-law/replay-write";',
      'import { caseLawProvisionAdmission } from "@/api/db/schema";',
      "export const advance = (executor: unknown) => {",
      '  const options = { table: caseLawProvisionAdmission, operation: { kind: "upsert" } };',
      "  const statement = replayRawWrite(options);",
      `  ${write};`,
      "};",
    ].join("\n");
    expect(
      await lintSingleRule(RULE, replay, { sourcePath: SOURCE_PATH }),
    ).toEqual([6]);
    expect(
      await lintSingleRule(RULE, replay, {
        sourcePath: SOURCE_PATH,
        ruleOptionsForRoot: (root: string) => ({
          root,
          budgets: {
            [`${SOURCE_PATH}::advance`]: {
              "insert:caseLawProvisionAdmission": 1,
            },
          },
        }),
      }),
    ).toEqual([]);
  },
);

// Three owners: `saveRow` writes twice to `rows` inside an anonymous
// transaction callback, `clearRows` deletes once, and two `try` callbacks in
// different functions each write once.
const source = `
type Writer = { insert: (value: unknown) => void; delete: (value: unknown) => void };
declare const db: { transaction: (run: (tx: Writer) => void) => void };
declare const rows: unknown;
declare const audits: unknown;
declare const attempt: (step: { try: () => void }) => void;

export const saveRow = () => {
  db.transaction((tx) => {
    tx.insert(rows);
    tx.insert(rows);
  });
};

export function clearRows(tx: Writer) {
  tx.delete(rows);
}

export const first = (tx: Writer) => attempt({ try: () => tx.insert(rows) });
export const second = (tx: Writer) => attempt({ try: () => tx.insert(audits) });
`;

type Budgets = Record<string, Record<string, number>>;

const AT_BUDGET: Budgets = {
  saveRow: { "insert:rows": 2 },
  clearRows: { "delete:rows": 1 },
  "first.try": { "insert:rows": 1 },
  "second.try": { "insert:audits": 1 },
};

const lint = async (budgets: Budgets | null) =>
  await lintSingleRule(RULE, source, {
    sourcePath: SOURCE_PATH,
    ...(budgets === null
      ? {}
      : {
          ruleOptionsForRoot: (root: string) => ({
            budgets: Object.fromEntries(
              Object.entries(budgets).map(([owner, writes]) => [
                `${SOURCE_PATH}::${owner}`,
                writes,
              ]),
            ),
            root,
          }),
        }),
  });

describe("require-audit-on-mutation ledger budgets", () => {
  test("recognizes service-client lifecycle auditing only from its canonical owner", async () => {
    const mutation = `
declare const tx: { update: (row: unknown) => void };
export const save = () => {
  tx.update({ id: "row" });
  void recordServiceClientOperatorAuditEvent({ tx });
};`;
    expect(
      await lintSingleRule(
        RULE,
        `import { recordServiceClientOperatorAuditEvent } from "@/api/lib/db/service-client-audit";${mutation}`,
        { sourcePath: SOURCE_PATH },
      ),
    ).toEqual([]);
    expect(
      await lintSingleRule(
        RULE,
        `import { recordServiceClientOperatorAuditEvent } from "./other-store";${mutation}`,
        { sourcePath: SOURCE_PATH },
      ),
    ).toEqual([4]);
  });
  test.each(["@/api/lib/audit-log", "@/api/lib/db/audit-recording"])(
    "recognizes tenant group auditing from %s",
    async (module) => {
      const mutation = `
declare const tx: { update: (row: unknown) => void };
export const save = () => {
  tx.update({ id: "row" });
  void recordAuditGroups({ tx, groups: [] });
};`;
      expect(
        await lintSingleRule(
          RULE,
          `import { recordAuditGroups } from "${module}";${mutation}`,
          { sourcePath: SOURCE_PATH },
        ),
      ).toEqual([]);
      expect(
        await lintSingleRule(
          RULE,
          `import { recordAuditGroups } from "./other-store";${mutation}`,
          { sourcePath: SOURCE_PATH },
        ),
      ).toEqual([4]);
    },
  );

  test("a file without ledger rows is held to the full rule", async () => {
    expect(await lint(null)).toEqual([10, 11, 16, 19, 20]);
  });

  test("owners at their budget pass, keyed by the path of named functions", async () => {
    expect(await lint(AT_BUDGET)).toEqual([]);
  });

  test("an owner over its budget reports every write to that target", async () => {
    expect(await lint({ ...AT_BUDGET, saveRow: { "insert:rows": 1 } })).toEqual(
      [10, 11],
    );
  });

  test("a write to another target is not covered by the same count", async () => {
    // Same count, different table: the swapped-in write is new.
    expect(
      await lint({ ...AT_BUDGET, clearRows: { "delete:audits": 1 } }),
    ).toHaveLength(2);
  });

  test("same-named callbacks in different functions are separate owners", async () => {
    // The unreached budget is reported on the first statement, line 2.
    expect(
      await lint({
        ...AT_BUDGET,
        "first.try": { "insert:rows": 1, "insert:audits": 1 },
        "second.try": {},
      }),
    ).toEqual([2, 20]);
  });

  test("an owner the ledger does not name has no budget", async () => {
    const { clearRows: _cleared, ...rest } = AT_BUDGET;
    expect(await lint(rest)).toEqual([16]);
  });

  test("a budget above the current count is reported as stale", async () => {
    expect(
      await lint({ ...AT_BUDGET, saveRow: { "insert:rows": 3 } }),
    ).toHaveLength(1);
  });
});

const MEMBER_RUN_PATH = "apps/api/src/lib/flows/flow-executor.ts";
// Every write in the fixture, reported when no budget or registration covers
// the file; a rejected registration also reports the program, whose span
// starts at the first token after the fixture's leading newline.
const FIXTURE_WRITE_LINES = [10, 11, 16, 19, 20];

const lintSystemModule = async (
  sourcePath: string,
  systemModules: Record<string, string>,
) =>
  await lintSingleRule(RULE, source, {
    sourcePath,
    ruleOptionsForRoot: (root: string) => ({ root, systemModules }),
  });

describe("require-audit-on-mutation system modules", () => {
  test("a registered system module's writes are audited by its actor's run", async () => {
    expect(
      await lintSystemModule(SOURCE_PATH, {
        [SOURCE_PATH]: "system:file-comparison-sweep",
      }),
    ).toEqual([]);
  });

  test("a module registered to an unknown actor is reported and stays held to the rule", async () => {
    expect(
      await lintSystemModule(SOURCE_PATH, {
        [SOURCE_PATH]: "system:not-an-actor",
      }),
    ).toEqual([2, ...FIXTURE_WRITE_LINES]);
  });

  test("a member-run module cannot be registered as a system module", async () => {
    expect(
      await lintSystemModule(MEMBER_RUN_PATH, {
        [MEMBER_RUN_PATH]: "system:file-comparison-sweep",
      }),
    ).toEqual([2, ...FIXTURE_WRITE_LINES]);
  });

  test("another file's registration does not cover this one", async () => {
    expect(
      await lintSystemModule(SOURCE_PATH, {
        "apps/api/src/lib/other-store.ts": "system:file-comparison-sweep",
      }),
    ).toEqual(FIXTURE_WRITE_LINES);
  });

  test("a replay mutation records through its tenantless maintenance audit owner", async () => {
    const recorded = `
import { recordReplayMaintenanceAuditEvent } from "@/api/lib/legal-search/case-law-replay-audit";

type Writer = { insert: (value: unknown) => void };

export const reserve = async (tx: Writer) => {
  tx.insert({ id: "receipt" });
  await recordReplayMaintenanceAuditEvent(tx, { action: "receipt-reserved" });
};
`;
    expect(
      await lintSingleRule(RULE, recorded, { sourcePath: SOURCE_PATH }),
    ).toEqual([]);
  });

  test("a function that records through recordSystemAudit is audited; a local namesake is not", async () => {
    const recorded = `
import { recordSystemAudit } from "@/api/lib/system-audit/record";

type Writer = { insert: (value: unknown) => void };

export const sweep = async (db: Writer) => {
  db.insert({ id: "one" });
  await recordSystemAudit(db, "system:file-comparison-sweep", {
    subject: "run",
    counts: { sweptUploads: 1 },
  });
};

const recordSystemAuditLocally = async (_db: Writer) => {};

export const unaudited = async (db: Writer) => {
  db.insert({ id: "two" });
  await recordSystemAuditLocally(db);
};
`;
    expect(
      await lintSingleRule(RULE, recorded, { sourcePath: SOURCE_PATH }),
    ).toEqual([17]);
  });
});

const lintDirective = async (body: string) =>
  await lintSingleRule(
    RULE,
    [
      "declare const tx: { insert: (row: unknown) => void; delete: (row: unknown) => void };",
      "declare const rows: unknown;",
      "declare const read: () => void;",
      body,
    ].join("\n"),
    { sourcePath: SOURCE_PATH },
  );

describe("audit directive placement", () => {
  test("block-body and adjacent expression-body directives are accepted", async () => {
    expect(
      await lintDirective(
        [
          "export const block = () => {",
          "  // audit: skip - scheduler reconciliation records its own event",
          "  return tx.insert(rows);",
          "};",
          "export const expression = () =>",
          "  // audit: skip - scheduler reconciliation records its own event",
          "  tx.insert(rows);",
          "export const awaited = async () =>",
          "  // audit: skip - scheduler reconciliation records its own event",
          "  await tx.insert(rows);",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("a directive describes only its adjacent mutation expression", async () => {
    expect(
      await lintDirective(
        [
          "export const write = () => [",
          "  // audit: skip - scheduler reconciliation records its own event",
          "  tx.insert(rows),",
          "  tx.delete(rows)",
          "];",
        ].join("\n"),
      ),
    ).toEqual([7]);
  });

  test("a directive above another call or value leaves subsequent mutations checked", async () => {
    const results = await Promise.all(
      ["read()", "1"].map(async (lintCase, index) => {
        const expression = lintCase;

        return {
          label: `case ${index + 1}: ${JSON.stringify(lintCase)}`,
          result: await lintDirective(
            [
              "export const write = () => [",
              "  // audit: skip - scheduler reconciliation records its own event",
              `  ${expression},`,
              "  tx.insert(rows)",
              "];",
            ].join("\n"),
          ),
          expected: [7],
        };
      }),
    );
    expect(results.map(({ label, result }) => ({ label, result }))).toEqual(
      results.map(({ label, expected }) => ({ label, result: expected })),
    );
  });

  test("a gap or an unjustified reason leaves the mutation checked", async () => {
    const results = await Promise.all(
      [
        "  // audit: skip - scheduler reconciliation records its own event\n",
        "  // audit: skip - scheduler",
        "",
      ].map(async (lintCase, index) => {
        const before = lintCase;
        const directiveSource = [
          "export const write = () =>",
          before,
          "  tx.insert(rows);",
        ].join("\n");

        return {
          label: `case ${index + 1}: ${JSON.stringify(lintCase)}`,
          result: await lintDirective(directiveSource),
          expected: [
            sourceLineNumber(directiveSource, directiveSource.length) + 3,
          ],
        };
      }),
    );
    expect(results.map(({ label, result }) => ({ label, result }))).toEqual(
      results.map(({ label, expected }) => ({ label, result: expected })),
    );
  });

  test("an adjacent directive on a nested arrow leaves the parent mutation checked", async () => {
    expect(
      await lintDirective(
        [
          "export const parent = () => {",
          "  const child = () =>",
          "    // audit: skip - scheduler reconciliation records its own event",
          "    tx.insert(rows);",
          "  tx.delete(rows);",
          "  child();",
          "};",
        ].join("\n"),
      ),
    ).toEqual([8]);
  });

  test("one directive covers only the first mutation when calls share a line", async () => {
    expect(
      await lintDirective(
        [
          "export const write = () => [",
          "  // audit: skip - scheduler reconciliation records its own event",
          "  tx.insert(rows), tx.delete(rows)",
          "];",
        ].join("\n"),
      ),
    ).toEqual([6]);
  });
});

test("directive placement leaves ledger write counts identical", async () => {
  const placements = [
    [
      "export const skipped = () => {",
      "  // audit: skip - scheduler reconciliation records its own event",
      "  return tx.insert(rows);",
      "};",
    ],
    [
      "export const skipped = () =>",
      "  // audit: skip - scheduler reconciliation records its own event",
      "  tx.insert(rows);",
    ],
  ];
  const results = await Promise.all(
    placements.map(async (placement, index) => {
      const directiveSource = [
        "declare const tx: { insert: (row: unknown) => void; delete: (row: unknown) => void };",
        "declare const rows: unknown;",
        ...placement,
        "export const counted = () => tx.delete(rows);",
      ].join("\n");
      const census = await lintSingleRule(RULE, directiveSource, {
        sourcePath: SOURCE_PATH,
        ruleOptionsForRoot: (root) => ({ root, census: true }),
      });
      const budgeted = await lintSingleRule(RULE, directiveSource, {
        sourcePath: SOURCE_PATH,
        ruleOptionsForRoot: (root) => ({
          root,
          budgets: { [`${SOURCE_PATH}::counted`]: { "delete:rows": 1 } },
        }),
      });
      return { label: `placement ${index + 1}`, census, budgeted };
    }),
  );
  expect(results).toEqual(
    placements.map((_, index) => ({
      label: `placement ${index + 1}`,
      census: [index === 0 ? 7 : 6],
      budgeted: [],
    })),
  );
});

test("the recorder owns audit insertion while other writes still require an event", async () => {
  const accountInsert =
    "export const record = (tx) => tx.insert(accountAuditLogs);";
  expect(
    await lintSingleRule(RULE, accountInsert, {
      sourcePath: "apps/api/src/lib/db/audit-recording.ts",
      ruleOptionsForRoot: (root) => ({ root }),
    }),
  ).toEqual([]);
  expect(
    await lintSingleRule(RULE, accountInsert, {
      sourcePath: SOURCE_PATH,
      ruleOptionsForRoot: (root) => ({ root }),
    }),
  ).toEqual([1]);
  expect(
    await lintSingleRule(
      RULE,
      "export const record = (tx) => tx.insert(otherRows);",
      {
        sourcePath: "apps/api/src/lib/db/audit-recording.ts",
        ruleOptionsForRoot: (root) => ({ root }),
      },
    ),
  ).toEqual([1]);
});

test("the corpus trail's writer owns its index-job inserts and nothing else", async () => {
  const trailPath = "apps/api/src/lib/legal-search/corpus-index-job-audit.ts";
  const trailInsert =
    "export const record = (tx) => tx.insert(caseLawIndexJobs);";
  expect(
    await lintSingleRule(RULE, trailInsert, {
      sourcePath: trailPath,
      ruleOptionsForRoot: (root) => ({ root }),
    }),
  ).toEqual([]);
  expect(
    await lintSingleRule(RULE, trailInsert, {
      sourcePath: SOURCE_PATH,
      ruleOptionsForRoot: (root) => ({ root }),
    }),
  ).toEqual([1]);
  expect(
    await lintSingleRule(
      RULE,
      "export const record = (tx) => tx.delete(caseLawIndexJobs);",
      { sourcePath: trailPath, ruleOptionsForRoot: (root) => ({ root }) },
    ),
  ).toEqual([1]);
});

describe("raw inserts owned by the canonical audit recorder", () => {
  const recorderPath = "apps/api/src/lib/db/audit-recording.ts";
  const lintRawInsert = async (
    fixtureSource: string,
    sourcePath = recorderPath,
  ) =>
    await lintSingleRule(RULE, fixtureSource, {
      sourcePath,
      ruleOptionsForRoot: (root) => ({ root }),
    });

  test.each([
    ["@/api/db/schema", "auditLogs"],
    ["@/api/db/schema", "accountAuditLogs"],
    ["@/api/db/schema/contacts", "auditLogs"],
    ["@/api/db/schema/contacts", "accountAuditLogs"],
  ])("admits %s's %s only in the recorder", async (module, table) => {
    const insertSource = [
      'import { sql as query } from "drizzle-orm";',
      `import { ${table} as auditTable } from "${module}";`,
      `export const record = (tx) => tx.execute(query\`INSERT INTO \${auditTable} (id) SELECT \${id} WHERE \${live} RETURNING \${auditTable.id}\`);`,
    ].join("\n");
    expect(await lintRawInsert(insertSource)).toEqual([]);
    expect(await lintRawInsert(insertSource, SOURCE_PATH)).toEqual([3]);
  });

  test.each([
    "const auditLogs = {};",
    'import { entities as auditLogs } from "@/api/db/schema";',
    'import { auditLogs } from "@/api/lib/other-schema";',
  ])("rejects unproven audit table provenance: %s", async (declaration) => {
    expect(
      await lintRawInsert(
        [
          'import { sql } from "drizzle-orm";',
          declaration,
          `export const record = (tx) => tx.execute(sql\`INSERT INTO \${auditLogs} (id) VALUES (\${id})\`);`,
        ].join("\n"),
      ),
    ).toEqual([3]);
  });

  test("other raw mutations in the recorder still require an audit event", async () => {
    expect(
      await lintRawInsert(
        [
          'import { sql } from "drizzle-orm";',
          'import { auditLogs, entities } from "@/api/db/schema";',
          "export const record = async (tx) => {",
          `  await tx.execute(sql\`INSERT INTO \${auditLogs} (id) VALUES (\${id})\`);`,
          `  await tx.execute(sql\`INSERT INTO \${entities} (id) VALUES (\${id})\`);`,
          `  await tx.execute(sql\`DELETE FROM \${auditLogs} WHERE id = \${id}\`);`,
          "};",
        ].join("\n"),
      ),
    ).toEqual([5, 6]);
  });

  test("an audit insert cannot hide a second raw statement", async () => {
    expect(
      await lintRawInsert(
        [
          'import { sql } from "drizzle-orm";',
          'import { auditLogs, entities } from "@/api/db/schema";',
          `export const record = (tx) => tx.execute(sql\`INSERT INTO \${auditLogs} (id) VALUES (\${id}); DELETE FROM \${entities}\`);`,
        ].join("\n"),
      ),
    ).toEqual([3]);
  });
});

// Sampled from the storage link routes: the audited link grant audits the
// mutation beside it, as the URL-only grant does.
test("an audited download link counts as the mutation's audit", async () => {
  expect(
    await lintSingleRule(
      RULE,
      `import { auditedDownloadLink } from "@/api/lib/audited-download";
declare const tx: { insert: (value: unknown) => void };
declare const grant: Parameters<typeof auditedDownloadLink>[0];
export const grantLink = async () => {
  tx.insert({ id: "grant" });
  await auditedDownloadLink(grant);
};
export const unaudited = () => {
  tx.insert({ id: "bare" });
};`,
      { sourcePath: SOURCE_PATH },
    ),
  ).toEqual([9]);
});

describe("single-row mutation outcomes", () => {
  const underHandler = async (snippet: string) =>
    await lintSingleRule(RULE, snippet, {
      sourcePath: "apps/api/src/handlers/examples/delete.ts",
      ruleOptionsForRoot: (root) => ({ root }),
    });
  const start = "export async function remove(tx, recordAuditEvent) {";
  const audit = "  await recordAuditEvent(tx, { resourceId: id });";
  const updateAudit =
    "  await recordAuditEvent(tx, { action: AUDIT_ACTION.UPDATE, resourceId: id });";
  test("rejects a stale read followed by a discarded single-row update and its audit", async () => {
    const snippet = [
      start,
      "  const existing = await tx.query.rows.findFirst();",
      "  await tx.update(rows).set(patch).where(and(eq(rows.organizationId, org), eq(rows.id, id)));",
      updateAudit,
      "  await tx.update(rows).set(patch).where(eq(id, rows.id)).returning({ id: rows.id });",
      updateAudit,
      "}",
    ].join("\n");
    expect(await underHandler(snippet)).toEqual([3, 5]);
  });
  test("leaves checked updates, bulk writes and secondary effects alone", async () => {
    const snippet = [
      start,
      "  const [written] = await tx.update(rows).set(patch).where(eq(rows.id,id)).returning();",
      "  if (!written) return;",
      updateAudit,
      "  await tx.update(rows).set(patch).where(eq(rows.parentId,id));",
      updateAudit,
      "  await tx.update(rows).set(patch).where(inArray(rows.id,ids));",
      updateAudit,
      "  await db.update(rows).set(patch).where(eq(rows.id,id));",
      updateAudit,
      "  await tx.update(rows).set(patch).where(eq(rows.id,id));",
      "  await recordAuditEvent(tx, { action: AUDIT_ACTION.CREATE, resourceId: id });",
      "}",
    ].join("\n");
    expect(await underHandler(snippet)).toEqual([]);
  });
  test("a prior read and a discarded returning clause cannot establish removal", async () => {
    const snippet = [
      start,
      "  const existing = await tx.query.rows.findFirst();",
      "  await tx.delete(rows).where(and(eq(rows.organizationId, org), eq(rows.id, id)));",
      audit,
      "}",
      "export async function other(tx, recordAuditEvent) {",
      "  await tx.delete(rows).where(eq(id, rows.id)).returning();",
      audit,
      "}",
    ].join("\n");
    expect(await underHandler(snippet)).toEqual([3, 7]);
  });
  test("accepts checked outcomes and leaves bulk, sibling and separate transaction writes alone", async () => {
    const snippet = [
      start,
      "  const [removed] = await tx.delete(rows).where(eq(rows.id, id)).returning();",
      "  if (!removed) return;",
      "  await tx.delete(parts).where(eq(parts.parentId, removed.id));",
      "  await tx.delete(rows).where(inArray(rows.id, ids));",
      "  await tx.delete(rows).where(eq(other.id, id));",
      "  await db.delete(rows).where(eq(rows.id, id));",
      "  if (clean) { await tx.delete(rows).where(eq(rows.id, id)); }",
      audit,
      "}",
    ].join("\n");
    expect(await underHandler(snippet)).toEqual([]);
  });
});
