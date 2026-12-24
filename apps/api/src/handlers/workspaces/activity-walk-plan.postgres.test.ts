import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { auditLogs, entities, entityVersions } from "@/api/db/schema";
import type { TransactionOf } from "@/api/db/scoped";
import { setScopedTransactionSettings } from "@/api/db/scoped";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { seedTimeEntryReportScaling } from "@/api/tests/read-scaling/time-entry-report";

import { toMatterActivityFilters } from "./matter-activity-query";
import { readOverviewActivityPage } from "./read-overview-activity.query";

const ORGANIZATION_INDEX = "audit_logs_org_created_id_idx";
const MATTER_INDEX = "audit_logs_org_workspace_created_id_idx";
const ROUNDS = 40;

type Statement = { query: string; params: unknown[] };
type Fixture = Awaited<ReturnType<typeof seedTimeEntryReportScaling>>;
type Runner = { execute: (query: SQL) => PromiseLike<unknown> };

const print = (label: string, value: unknown) =>
  process.stdout.write(
    `walk-plan ${label} ${JSON.stringify(value, (_key, field: unknown) =>
      typeof field === "bigint" ? String(field) : field,
    )}\n`,
  );

const read = async (runner: Runner, query: SQL) =>
  executedRows(await runner.execute(query)).map((row) =>
    isRecord(row) ? row : panic("A row is no record"),
  );

const literal = (value: unknown) =>
  typeof value === "number"
    ? String(value)
    : `'${String(value).replaceAll("'", "''")}'`;

/** The statement with its values written in, as `EXPLAIN` takes it. */
const written = ({ query, params }: Statement) =>
  query.replaceAll(/\$(\d+)/gu, (_match, position: string) =>
    literal(params.at(Number(position) - 1)),
  );

const scope = async (tx: TransactionOf<GatedTestDb>, fixture: Fixture) => {
  await setScopedTransactionSettings({
    tx,
    organizationId: fixture.organizationId,
    userId: fixture.userId,
    workspaceScope: {
      type: WORKSPACE_ACCESS_MODE.membership,
      serverValidatedWorkspaceIds: [fixture.workspaceId],
    },
    featureIds: [],
  });
};

const fetchedRows = async (tx: Runner) =>
  Number(
    (
      await read(
        tx,
        sql`SELECT coalesce(idx_tup_fetch, 0) + seq_tup_read AS n
          FROM pg_catalog.pg_stat_xact_user_tables WHERE relname = 'audit_logs'`,
      )
    ).at(0)?.["n"] ?? 0,
  );

/** The first page, and the rows of the audit log it read. */
const readFirstPage = async (db: GatedTestDb, fixture: Fixture) => {
  const counted: number[] = [];
  const page = await readOverviewActivityPage({
    cursor: null,
    limit: 50,
    filters: toMatterActivityFilters({ category: "all" }),
    featureAccessSnapshot: fixture.context.featureAccessSnapshot,
    organizationId: fixture.organizationId,
    userId: fixture.userId,
    workspaceId: fixture.workspaceId,
    safeDb: async (work) =>
      Result.ok(
        await db.transaction(async (tx) => {
          await scope(tx, fixture);
          await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
          const before = await fetchedRows(tx);
          const value = await work(tx);
          counted.push((await fetchedRows(tx)) - before);
          return value;
        }),
      ),
  });
  if (page.isErr()) {
    throw page.error;
  }
  return counted.at(0) ?? panic("The page was not counted");
};

/** The walk's scan with one index gone, or with all of them. */
const scanOf = async (
  db: GatedTestDb,
  {
    fixture,
    walk,
    without,
  }: {
    fixture: Fixture;
    walk: Statement;
    without: string | null;
  },
) => {
  const scans: string[] = [];
  const undone = await Result.tryPromise({
    try: async () =>
      await db.transaction(async (tx) => {
        if (without !== null) {
          await tx.execute(sql.raw(`DROP INDEX ${without}`));
        }
        await scope(tx, fixture);
        await tx.execute(sql`SELECT set_config('enable_sort', 'off', true),
          set_config('enable_incremental_sort', 'off', true)`);
        for (const row of await read(tx, sql.raw(`EXPLAIN ${written(walk)}`))) {
          const line = String(row["QUERY PLAN"]);
          if (line.includes(" audit_logs_1 ") && line.includes("Scan")) {
            scans.push(line.trim().replace(/^.*using (\S+) on.*cost=/u, "$1 "));
          }
        }
        return tx.rollback();
      }),
    catch: (cause) => cause,
  });
  if (scans.length === 0) {
    throw Result.isError(undone) ? undone.error : panic("No scan was planned");
  }
  return scans.at(0) ?? panic("No scan was planned");
};

type SeedOptions = {
  organizationId: string;
  workspaceId: string | null;
  userId: string;
  from: number;
  to: number;
};

const seedEntries = async (
  db: GatedTestDb,
  { organizationId, workspaceId, userId, from, to }: SeedOptions,
) => {
  await db.execute(
    workspaceId === null
      ? sql`
        INSERT INTO ${auditLogs} (id, organization_id, user_id, action,
          resource_type, resource_id, performer_type)
        SELECT gen_random_uuid(), ${organizationId}, ${userId}, 'update',
          'contact', gen_random_uuid()::text, 'user'
        FROM generate_series(${from}::int, ${to}::int)`
      : sql`
        INSERT INTO ${auditLogs} (id, organization_id, workspace_id, user_id,
          action, resource_type, resource_id, changes, performer_type,
          activity_category, created_at)
        SELECT gen_random_uuid(), ${organizationId}, ${workspaceId}, ${userId},
          'update', CASE n % 4 WHEN 1 THEN 'entity_version'
            WHEN 3 THEN 'workspace_contact' ELSE 'entity' END,
          gen_random_uuid()::text,
          jsonb_build_object('name', jsonb_build_object('old', 'Draft', 'new', 'Agreement')),
          'user', CASE WHEN n % 8 = 0 THEN NULL WHEN n % 4 = 3 THEN 'team'
            ELSE 'documents' END,
          timestamptz '2026-01-01 00:00:00Z' - n * interval '1 second'
        FROM generate_series(${from}::int, ${to}::int) AS n`,
  );
};

const analyze = async (db: GatedTestDb) => {
  await db.execute(sql`ANALYZE ${auditLogs}, ${entities}, ${entityVersions}`);
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "the plan of a matter's activity page",
  () => {
    test("is printed with what each index would cost", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const captured: Statement[] = [];
          const { db } = openClient({
            max: 1,
            logger: {
              logQuery: (query, params) => {
                if (query.includes("activity_changes")) {
                  captured.push({ query, params });
                }
              },
            },
          });
          print(
            "server",
            await read(
              db,
              sql`SELECT version(), current_setting('random_page_cost') AS random_page_cost,
                current_setting('default_statistics_target') AS target,
                (SELECT count(*) FROM audit_logs)::int AS found,
                (SELECT reltuples FROM pg_class WHERE oid = 'audit_logs'::regclass) AS tuples`,
            ),
          );

          const report = async (label: string, fixture: Fixture) => {
            captured.length = 0;
            const rows = await readFirstPage(db, fixture);
            const walk = captured.at(0) ?? panic("No walk was read");
            const chosen = await scanOf(db, { fixture, walk, without: null });
            const matter = await scanOf(db, {
              fixture,
              walk,
              without: ORGANIZATION_INDEX,
            });
            const organization = await scanOf(db, {
              fixture,
              walk,
              without: MATTER_INDEX,
            });
            const sizes = await read(
              db,
              sql`SELECT pg_relation_size('audit_logs') / 8192 AS heap,
                pg_relation_size(${ORGANIZATION_INDEX}) / 8192 AS organization,
                pg_relation_size(${MATTER_INDEX}) / 8192 AS matter,
                (SELECT reltuples FROM pg_class WHERE oid = 'audit_logs'::regclass) AS tuples`,
            );
            const own = chosen.startsWith(MATTER_INDEX) ? "own" : "WIDER";
            print(`${own} ${label}`, {
              rows,
              chosen,
              matter,
              organization,
              sizes,
            });
            if (own === "WIDER" || rows > 1000) {
              print(
                `statistics ${label}`,
                await read(
                  db,
                  sql`SELECT attname, n_distinct, null_frac, correlation,
                    array_length(most_common_freqs, 1) AS common,
                    strpos(most_common_vals::text, ${fixture.organizationId}) > 0 AS knows_organization,
                    strpos(most_common_vals::text, ${fixture.workspaceId}) > 0 AS knows_matter
                    FROM pg_stats WHERE tablename = 'audit_logs'
                      AND attname IN ('organization_id', 'workspace_id')`,
                ),
              );
            }
          };

          for (let round = 0; round < ROUNDS; round += 1) {
            // db-await-in-loop: each round starts on what the last one left
            const fixture = await seedTimeEntryReportScaling(db, 1);
            const own = {
              organizationId: fixture.organizationId,
              userId: fixture.userId,
            };
            const { workspaceId } = fixture;
            await seedEntries(db, { ...own, workspaceId, from: 1, to: 1000 });
            await seedEntries(db, {
              ...own,
              workspaceId: null,
              from: 1,
              to: 1000,
            });
            if (round % 4 === 3) {
              await report(`round ${round}, 1000, not known yet`, fixture);
            }
            await analyze(db);
            await report(`round ${round}, 1000`, fixture);
            await seedEntries(db, {
              ...own,
              workspaceId,
              from: 1001,
              to: 4000,
            });
            await seedEntries(db, {
              ...own,
              workspaceId: null,
              from: 1001,
              to: 4000,
            });
            await analyze(db);
            await report(`round ${round}, 4000`, fixture);
            if (round % 4 !== 1) {
              await db.execute(
                sql`DELETE FROM ${auditLogs} WHERE ${auditLogs.organizationId} = ${fixture.organizationId}`,
              );
            }
          }
          expect(captured.length).toBeGreaterThan(0);
        },
      );
    }, 600_000); // timeout: forty rounds of eight thousand entries
  },
);
