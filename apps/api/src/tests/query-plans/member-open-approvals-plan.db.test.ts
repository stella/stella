import { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { timeEntries } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { memberOpenApprovals } from "@/api/lib/member-assignment-offboarding";

import approvalQueue from "../../db/online-migration-entries/indexes-time-entries-approval-queue-idx";
import submittedQueue from "../../db/online-migration-entries/indexes-time-entries-submitted-queue-idx";
import { explainRoot, scanOccurrences } from "./plan-walker";

/**
 * A departing member's open approvals, read by both statuses in one
 * statement: each status through its own index, for every offboarding scope.
 */

const ENTRIES = 40_000;
const ORGANIZATIONS = 100;
const APPROVERS = 97;
const STATUS_INDEXES = [approvalQueue, submittedQueue].map(
  ({ values }) => values.at(0) ?? panic("the entry builds one index"),
);
const userId = toSafeId<"user">("user-5");
const dialect = new PgDialect();
let client: PGlite;

// timeout: seeds and analyzes 40,000 entries.
beforeAll(
  async () => {
    client = new PGlite();
    await client.exec(`
      CREATE TABLE organization (id text PRIMARY KEY);
      CREATE TABLE time_entries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id text NOT NULL, workspace_id uuid,
        approver_user_id text, status text NOT NULL,
        date_worked date NOT NULL DEFAULT '2026-01-01',
        narrative text NOT NULL DEFAULT repeat('x', 200)
      );
      INSERT INTO organization
        SELECT 'org-' || n FROM generate_series(0, ${String(ORGANIZATIONS - 1)}) AS n;
      INSERT INTO time_entries (organization_id, workspace_id, approver_user_id, status)
        SELECT 'org-' || CASE WHEN n % 2 = 0 THEN 1 ELSE n % ${String(ORGANIZATIONS)} END,
          ('00000000-0000-4000-8000-' || lpad((n % 300)::text, 12, '0'))::uuid,
          'user-' || n % ${String(APPROVERS)},
          CASE n % 10 WHEN 0 THEN 'submitted' WHEN 1 THEN 'draft' ELSE 'approved' END
          FROM generate_series(1, ${String(ENTRIES)}) AS n;
      CREATE INDEX time_entries_org_status_date_id_idx
        ON time_entries (organization_id, status, date_worked, id);
      CREATE INDEX time_entries_ws_status_idx ON time_entries (workspace_id, status);
    `);
    for (const { createSql } of STATUS_INDEXES) {
      await client.query(createSql);
    }
    await client.exec("ANALYZE organization, time_entries;");
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

const openApprovalScans = async (
  scope: Parameters<typeof memberOpenApprovals>[0]["scope"],
) => {
  const { sql: text, params } = dialect.sqlToQuery(sql`
    SELECT ${timeEntries.id} FROM ${timeEntries}
     WHERE ${memberOpenApprovals({ scope, userId })}
     ORDER BY ${timeEntries.id} LIMIT 100 FOR UPDATE NOWAIT`);
  const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
    params,
  );
  return scanOccurrences(explainRoot(rows)).filter(
    ({ relation }) => relation === "time_entries",
  );
};

test.each([
  {
    type: "organization",
    organizationId: toSafeId<"organization">("org-1"),
  },
  { type: "account" },
] as const)(
  "each status is read through its own index: $type",
  async (scope) => {
    const scans = await openApprovalScans(scope);
    expect(scans.filter(({ nodeType }) => nodeType === "Seq Scan")).toEqual([]);
    // A combined scan lists its indexes in one string.
    expect(
      scans.flatMap(({ index }) => index?.split(", ") ?? []).toSorted(),
    ).toEqual(STATUS_INDEXES.map(({ name }) => name).toSorted());
  },
);

test("a matter's entries are read through an index in both statuses", async () => {
  const scans = await openApprovalScans({
    type: "workspace",
    workspaceId: toSafeId<"workspace">("00000000-0000-4000-8000-000000000005"),
  });
  expect(scans.length).toBeGreaterThan(0);
  expect(scans.filter(({ nodeType }) => nodeType === "Seq Scan")).toEqual([]);
});
