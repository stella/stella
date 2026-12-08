// Two migrations the stamp order rule lets apply in either order must leave
// identical databases both ways: fresh databases apply them in stamp order,
// deployed ones in merge order. Each case applies both orders to clones of one
// database and compares the rehearsal's catalog snapshot (schema, privileges,
// ledger and row digests) plus column order, which it keys away, comments,
// sequence positions and inheritance.

import { panic } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  compareCatalogs,
  snapshotCatalog,
} from "../../../../scripts/migration-catalog";
import {
  commuteRefusal,
  migrationReach,
} from "../../../../scripts/migration-commute";
import { withGatedTestClients } from "../tests/gated-test-database";
import { readCommittedMigrations } from "../tests/stella-table-privileges";
import { runMigrations } from "./migration-runner";

type Migration = { name: string; sql: string };

// Cluster roles outlive scratch databases, so only their CREATE statements
// need guards.
const guardRoles = (sql: string) =>
  sql.replace(
    /CREATE ROLE ([a-z_][a-z0-9_]*) NOLOGIN;/gu,
    (_statement, role: string) =>
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$;`,
  );

const databaseUrlOf = (name: string) => {
  const url = new URL(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL is required"),
  );
  url.pathname = `/${name}`;
  return url.toString();
};

/** Applies `migrations` to database `name` with the real migrator, in order. */
const migrate = async (name: string, migrations: readonly Migration[]) => {
  const bundle = mkdtempSync(path.join(tmpdir(), "stella-commute-"));
  try {
    for (const migration of migrations) {
      mkdirSync(path.join(bundle, migration.name));
      writeFileSync(
        path.join(bundle, migration.name, "migration.sql"),
        guardRoles(migration.sql),
      );
    }
    await withGatedTestClients(databaseUrlOf(name), async ({ openClient }) => {
      const connection = await openClient().sql.reserve();
      try {
        const result = await runMigrations({
          connection,
          databaseUrl: databaseUrlOf(name),
          migrationsFolder: bundle,
          ebs: { type: "disabled" },
          // Online repairs target the fully migrated schema; both orders
          // skip them alike.
          runOnline: async () => ({ type: "complete" }),
        });
        expect(result.status).toBe("applied");
      } finally {
        await connection.release();
      }
    });
  } finally {
    rmSync(bundle, { recursive: true, force: true });
  }
};

const snapshot = async (name: string) =>
  await withGatedTestClients(databaseUrlOf(name), async ({ openClient }) => {
    const client: SQL = openClient().sql;
    return {
      catalog: await snapshotCatalog(client),
      columnOrder: await client.unsafe<{ key: string }[]>(
        `SELECT n.nspname || '.' || c.relname || ':' || string_agg(a.attname, ',' ORDER BY a.attnum) AS key
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
           AND c.relkind IN ('r', 'p', 'v', 'm') AND a.attnum > 0 AND NOT a.attisdropped
         GROUP BY n.nspname, c.relname ORDER BY 1`,
      ),
      // What the rehearsal's snapshot leaves out: comments, sequence
      // positions, inheritance and partition bounds. Role memberships are
      // cluster-wide, shared by both clones, so the reader orders every
      // role grant instead.
      extra: await client.unsafe<{ key: string }[]>(
        `SELECT 'comment ' || pg_describe_object(d.classoid, d.objoid, d.objsubid) || '=' || d.description AS key
         FROM pg_description d WHERE d.objoid >= 16384
         UNION ALL
         SELECT 'sequence ' || schemaname || '.' || sequencename || '=' || coalesce(last_value::text, 'unset')
         FROM pg_sequences
         UNION ALL
         SELECT 'inherits ' || i.inhrelid::regclass::text || '<' || i.inhparent::regclass::text || ':' || i.inhseqno
           || coalesce(' ' || pg_get_expr(c.relpartbound, c.oid), '')
         FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
         ORDER BY 1`,
      ),
    };
  });

/**
 * Differences between applying `[earlier, ...later]` and `[...later,
 * earlier]` on clones of `template`, migrated through `prefix`.
 */
const orderDifferences = async ({
  admin,
  template,
  prefix,
  earlier,
  later,
}: {
  admin: SQL;
  template: string;
  prefix: readonly Migration[];
  earlier: Migration;
  later: readonly Migration[];
}) => {
  const clones = [0, 1].map(
    () => `stella_commute_${Bun.randomUUIDv7().replaceAll("-", "")}`,
  );
  try {
    for (const clone of clones) {
      await admin.unsafe(`CREATE DATABASE "${clone}" TEMPLATE "${template}"`);
    }
    const [stampOrder = "", mergeOrder = ""] = clones;
    // One migrator run per migration, so each order is the order applied.
    for (const [database, order] of [
      [stampOrder, [earlier, ...later]],
      [mergeOrder, [...later, earlier]],
    ] as const) {
      const applied = [...prefix];
      for (const migration of order) {
        applied.push(migration);
        await migrate(database, applied);
      }
    }
    const [left, right] = [
      await snapshot(stampOrder),
      await snapshot(mergeOrder),
    ];
    return [
      ...compareCatalogs(left.catalog, right.catalog),
      ...(Bun.deepEquals(left.columnOrder, right.columnOrder)
        ? []
        : ["column order differs"]),
      ...left.extra
        .map(({ key }) => key)
        .filter((key) => !right.extra.some((other) => other.key === key))
        .map((key) => `only in stamp order: ${key}`),
      ...right.extra
        .map(({ key }) => key)
        .filter((key) => !left.extra.some((other) => other.key === key))
        .map((key) => `only in merge order: ${key}`),
    ];
  } finally {
    // migrate and snapshot close their clients before returning.
    for (const clone of clones) {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${clone}"`);
    }
  }
};

const accepted = (earlier: Migration, later: readonly Migration[]) =>
  later.map((migration) =>
    commuteRefusal({
      earlier: migrationReach(earlier.sql),
      later: migrationReach(migration.sql),
      laterName: migration.name,
    }),
  );

const withTemplate = async (
  prefix: readonly Migration[],
  run: (admin: SQL, template: string) => Promise<void>,
) => {
  await withGatedTestClients(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL is required"),
    async ({ openClient }) => {
      const admin = openClient().sql;
      const template = `stella_commute_${Bun.randomUUIDv7().replaceAll("-", "")}`;
      await admin.unsafe(`CREATE DATABASE "${template}"`);
      try {
        if (prefix.length > 0) {
          await migrate(template, prefix);
        }
        await run(admin, template);
      } finally {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${template}"`);
      }
    },
  );
};

const SETUP: Migration = {
  name: "20990101000000_setup",
  sql: [
    "CREATE TYPE state AS ENUM ('open', 'closed');",
    "CREATE TABLE u (id int PRIMARY KEY, state state NOT NULL DEFAULT 'open');",
    "INSERT INTO u (id) VALUES (1), (2);",
  ].join("\n--> statement-breakpoint\n"),
};

const fixture = (name: string, statements: readonly string[]): Migration => ({
  name,
  sql: statements.join("\n--> statement-breakpoint\n"),
});

// Pairs the rule accepts: both orders must be identical.
const COMMUTING: readonly [string, Migration, Migration][] = [
  [
    "new tables with foreign keys to one table, filled from it",
    fixture("20990102000000_a", [
      "CREATE TABLE a (id int PRIMARY KEY, u int REFERENCES u (id));",
      "INSERT INTO a (id, u) SELECT id, id FROM u;",
    ]),
    fixture("20990103000000_b", [
      "CREATE TABLE b (id int PRIMARY KEY, u int REFERENCES u (id) ON DELETE CASCADE);",
      "INSERT INTO b (id, u) SELECT id + 10, id FROM u WHERE state = 'open';",
    ]),
  ],
  [
    "indexes, a comment and a policy over one table",
    fixture("20990102000000_v", [
      "CREATE INDEX u_state_idx ON u (state) WHERE state = 'open';",
      "COMMENT ON INDEX u_state_idx IS 'open rows';",
    ]),
    fixture("20990103000000_w", [
      "CREATE INDEX u_id_state_idx ON u (id, state);",
      "CREATE TABLE w (id int REFERENCES u (id));",
      "ALTER TABLE w ENABLE ROW LEVEL SECURITY;",
      "CREATE POLICY w_rows ON w USING (id IN (SELECT id FROM u WHERE state = 'closed'));",
    ]),
  ],
];

// Pairs the rule refuses that do differ by order, so the comparison is shown
// to see a difference.
const ORDER_DEPENDENT: readonly [string, Migration, Migration][] = [
  [
    "two columns added to one table",
    fixture("20990102000000_col_a", ["ALTER TABLE u ADD COLUMN a text;"]),
    fixture("20990103000000_col_b", ["ALTER TABLE u ADD COLUMN b text;"]),
  ],
  [
    "two labels added to one enum",
    fixture("20990102000000_label_a", ["ALTER TYPE state ADD VALUE 'held';"]),
    fixture("20990103000000_label_b", ["ALTER TYPE state ADD VALUE 'gone';"]),
  ],
];

// Merge queue ejections the rule now accepts, replayed exactly: the
// committed migrations before the ejected one's original stamp, then the
// ejected migration (byte-identical to its committed, re-stamped folder) and
// every base migration merged ahead of it, in both orders.
const EJECTIONS = [
  {
    stamped: "20261107213000_desktop_runner_app_calls",
    committed: "20261108110000_desktop_runner_app_calls",
    newer: ["20261108090000_account_erasure_personal_records"],
  },
  {
    stamped: "20261112204000_legal_list_verification_runs_list_index",
    committed: "20261114103000_legal_list_verification_runs_list_index",
    newer: [
      "20261113013347_desktop_runner_run_output_keys",
      "20261113013447_desktop_runner_background_tasks",
    ],
  },
  {
    stamped: "20261125120000_chat_browser_site_notes",
    committed: "20261125120100_chat_browser_site_notes",
    newer: ["20261125120000_desktop_runner_site_grants"],
  },
  {
    stamped: "20261130225000_desktop_runner_completion_runs",
    committed: "20261201064500_desktop_runner_completion_runs",
    newer: ["20261201023700_activity_timeline_self_serve"],
  },
  {
    stamped: "20261207120001_case_law_held_attachment_declaring_index",
    committed: "20261208162920_case_law_held_attachment_declaring_index",
    newer: ["20261207120001_library_usage_org_keys"],
  },
  {
    stamped: "20261208163714_scheduler_job_statement_timeout_parking",
    committed: "20261208200541_scheduler_job_statement_timeout_parking",
    newer: ["20261208180301_case_law_citation_extraction_version"],
  },
] as const;

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "migrations the stamp order rule accepts",
  () => {
    // timeout: each case creates and migrates three scratch databases
    test.each(COMMUTING)(
      "%s leave identical databases in either order",
      async (_name, earlier, later) => {
        expect(accepted(earlier, [later])).toEqual([null]);
        await withTemplate([SETUP], async (admin, template) => {
          expect(
            await orderDifferences({
              admin,
              template,
              prefix: [SETUP],
              earlier,
              later: [later],
            }),
          ).toEqual([]);
        });
      },
      120_000,
    );

    // timeout: each case creates and migrates three scratch databases
    test.each(ORDER_DEPENDENT)(
      "%s are refused and do differ by order",
      async (_name, earlier, later) => {
        expect(accepted(earlier, [later])[0]).toStartWith("one writes");
        await withTemplate([SETUP], async (admin, template) => {
          expect(
            await orderDifferences({
              admin,
              template,
              prefix: [SETUP],
              earlier,
              later: [later],
            }),
          ).not.toEqual([]);
        });
      },
      120_000,
    );

    // timeout: the real migrator replays the committed history once
    test("ejected migrations the rule accepts leave identical databases in either order", async () => {
      const committed = readCommittedMigrations();
      const byName = new Map(
        committed.map((migration) => [migration.name, migration.sql]),
      );
      const read = (name: string) =>
        byName.get(name) ?? panic(`${name} is not a committed migration`);
      // Listed in stamp order: one template grows through the history and
      // each scenario clones it at the ejected migration's original place.
      expect(EJECTIONS.map(({ stamped }) => stamped)).toEqual(
        EJECTIONS.map(({ stamped }) => stamped).toSorted(),
      );
      await withTemplate([], async (admin, template) => {
        for (const scenario of EJECTIONS) {
          const excluded = new Set<string>([
            scenario.committed,
            ...scenario.newer,
          ]);
          const prefix = committed
            .filter(
              ({ name }) => name < scenario.stamped && !excluded.has(name),
            )
            .map(({ name, sql }) => ({ name, sql }));
          await migrate(template, prefix);
          const earlier = {
            name: scenario.stamped,
            sql: read(scenario.committed),
          };
          const later = scenario.newer.map((name) => ({
            name,
            sql: read(name),
          }));
          expect(accepted(earlier, later)).toEqual(later.map(() => null));
          expect(
            await orderDifferences({ admin, template, prefix, earlier, later }),
          ).toEqual([]);
        }
      });
    }, 1_200_000);
  },
);
