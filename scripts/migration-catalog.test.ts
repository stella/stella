import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The catalog module loads the API schema, which resolves the runtime mode
// once per process, so the API test defaults are seeded first.
await import("../apps/api/src/tests/setup-env");
const {
  compareCatalogs,
  digestColumnNames,
  ledgerPairs,
  queryRows,
  rowsByKey,
  seedFootprint,
  snapshotCatalog,
} = await import("./migration-catalog");

describe("migration catalog", () => {
  test("query rows convert bigints at every nesting level without changing other values", async () => {
    const rows = await queryRows(
      {
        unsafe: async () => [
          {
            bigint: 9_223_372_036_854_775_807n,
            number: 42,
            boolean: true,
            string: "value",
            null: null,
            array: [1n, 2, false, "nested", null, [3n]],
          },
        ],
      },
      "SELECT fixture",
    );

    expect(rows).toEqual([
      {
        bigint: "9223372036854775807",
        number: 42,
        boolean: true,
        string: "value",
        null: null,
        array: ["1", 2, false, "nested", null, ["3"]],
      },
    ]);
    expect(JSON.stringify(rows)).toBe(
      '[{"bigint":"9223372036854775807","number":42,"boolean":true,"string":"value","null":null,"array":["1",2,false,"nested",null,["3"]]}]',
    );
  });

  test("a snapshot remains JSON serializable when a catalog query returns bigint", async () => {
    const snapshot = await snapshotCatalog({
      unsafe: async (query) =>
        query.includes("FROM pg_namespace")
          ? [{ name: "public", value: 9_223_372_036_854_775_807n }]
          : [],
    });

    expect(JSON.stringify(snapshot)).toContain('"value":"9223372036854775807"');
  });

  test("snapshots retain ordered enum labels and sequential table digests", async () => {
    const digestQueries: string[] = [];
    let digestPending = false;
    const snapshot = await snapshotCatalog({
      unsafe: async (query) => {
        if (query.includes("c.relkind IN ('r', 'p', 'f')")) {
          return [
            { schema: "tenant", name: "alpha", kind: "r" },
            { schema: "tenant", name: "beta", kind: "r" },
            { schema: "drizzle", name: "ledger", kind: "r" },
            { schema: "tenant", name: "foreign", kind: "f" },
          ];
        }
        if (query.includes("FROM pg_enum")) {
          return [
            { schema: "tenant", name: "state", label: "new" },
            { schema: "tenant", name: "state", label: "done" },
            { schema: "other", name: "state", label: "archived" },
          ];
        }
        if (query.includes("SELECT count(*)::text AS count")) {
          expect(digestPending).toBe(false);
          digestPending = true;
          digestQueries.push(query);
          await Promise.resolve();
          digestPending = false;
          return [
            {
              count: 2n,
              digest: query.includes('"alpha"') ? "digest-a" : "digest-b",
            },
          ];
        }
        return [];
      },
    });
    expect(snapshot["enums"]).toEqual({
      "tenant.state": ["new", "done"],
      "other.state": ["archived"],
    });
    expect(snapshot["data"]).toEqual({
      "tenant.alpha": "2:digest-a",
      "tenant.beta": "2:digest-b",
    });
    expect(digestQueries).toHaveLength(2);
    expect(digestQueries[0]).toContain('FROM "tenant"."alpha" t');
    expect(digestQueries[1]).toContain('FROM "tenant"."beta" t');
  });

  test("column attnum order is not a difference", () => {
    const id = { schema: "public", table: "items", name: "id", type: "uuid" };
    const name = {
      schema: "public",
      table: "items",
      name: "name",
      type: "text",
    };
    const left = {
      columns: rowsByKey([id, name], ["schema", "table", "name"]),
    };
    const right = {
      columns: rowsByKey([name, id], ["schema", "table", "name"]),
    };
    expect(compareCatalogs(left, right)).toEqual([]);
  });

  test("a policy qual difference is reported at the policy", () => {
    const left = {
      policies: { "public.items.read": { qual: "tenant_id = 1" } },
    };
    const right = { policies: { "public.items.read": { qual: "true" } } };
    expect(compareCatalogs(left, right)).toEqual([
      'policies.public.items.read.qual: "tenant_id = 1" != "true"',
    ]);
  });

  test("enum label order is reported", () => {
    const left = { enums: { "public.status": ["new", "done"] } };
    const right = { enums: { "public.status": ["done", "new"] } };
    expect(compareCatalogs(left, right)).toEqual([
      'enums.public.status[0]: "new" != "done"',
      'enums.public.status[1]: "done" != "new"',
    ]);
  });

  test("volatile-default columns are excluded from data digests", () => {
    expect(
      digestColumnNames(
        [
          { name: "id", default: "gen_random_uuid()" },
          { name: "created_at", default: "now()" },
          { name: "sequence", default: "nextval('items_id_seq'::regclass)" },
          { name: "status", default: "'new'::text" },
          { name: "value", default: null },
        ],
        "public.items",
      ),
    ).toEqual(["status", "value"]);
  });

  test("measured backfill controller state is excluded; which backfills ran stays compared", () => {
    const columns = [
      { name: "name", default: null },
      { name: "cursor", default: null },
      { name: "batch", default: null },
      { name: "updated_at", default: "now()" },
    ];
    expect(
      digestColumnNames(columns, "public.database_backfill_states"),
    ).toEqual(["cursor", "name"]);
    // Another table's column of the same name is still data.
    expect(digestColumnNames(columns, "public.other_states")).toEqual([
      "batch",
      "cursor",
      "name",
    ]);
  });

  test("ledger is a name and hash set, independent of receipt id and timestamp", () => {
    const leftRows = [
      { name: "b", hash: "2", id: 1, applied_at: "yesterday" },
      { name: "a", hash: "1", id: 2, applied_at: "yesterday" },
      { name: "a", hash: "1", id: 3, applied_at: "today" },
    ];
    const rightRows = [
      { name: "a", hash: "1", id: 9, applied_at: "today" },
      { name: "b", hash: "2", id: 8, applied_at: "today" },
    ];
    const left = ledgerPairs(leftRows);
    const right = ledgerPairs(rightRows);
    expect(left).toEqual(right);
    expect(compareCatalogs({ ledger: left }, { ledger: right })).toEqual([]);
    expect(
      compareCatalogs(
        { ledger: left },
        { ledger: ledgerPairs([{ name: "a", hash: "other" }]) },
      ),
    ).not.toEqual([]);
  });

  test("seed footprint includes indirect writes and only masks cross-path row comparison", () => {
    const before = {
      data: {
        "public.direct": "0:empty",
        "public.via_trigger": "0:empty",
        "public.other": "1:same",
      },
    };
    const after = {
      data: {
        "public.direct": "1:seed",
        "public.via_trigger": "1:derived",
        "public.other": "1:same",
      },
    };
    const footprint = seedFootprint(before, after);
    expect(footprint).toEqual(["public.direct", "public.via_trigger"]);
    expect(compareCatalogs(after, before, new Set(footprint))).toEqual([]);
    expect(compareCatalogs(after, before)).toHaveLength(2);
    expect(
      compareCatalogs(
        after,
        { data: { ...after.data, "public.other": "1:drift" } },
        new Set(footprint),
      ),
    ).toEqual(['data.public.other: "1:same" != "1:drift"']);
  });
});

test("catalog CLI reserves exit 2 for observed drift and separates unreadable snapshots", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "catalog-verdict-"));
  const left = path.join(directory, "left.json");
  const right = path.join(directory, "right.json");
  try {
    writeFileSync(left, JSON.stringify({ data: { items: "same" } }));
    for (const { contents, exitCode, output } of [
      {
        contents: JSON.stringify({ data: { items: "same" } }),
        exitCode: 0,
        output: "catalogs match",
      },
      {
        contents: JSON.stringify({ data: { items: "changed" } }),
        exitCode: 2,
        output: 'data.items: "same" != "changed"',
      },
      { contents: "invalid json", exitCode: 1, output: "JSON Parse error" },
    ]) {
      writeFileSync(right, contents);
      const run = Bun.spawnSync({
        cmd: [
          process.execPath,
          path.join(import.meta.dir, "migration-catalog.ts"),
          "compare",
          left,
          right,
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run.exitCode).toBe(exitCode);
      const text = new TextDecoder().decode(
        exitCode === 0 ? run.stdout : run.stderr,
      );
      expect(text).toContain(output);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
