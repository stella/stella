import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";

import { organization } from "@/api/db/auth-schema";
import { workspaces } from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { defineOwedWork } from "@/api/lib/idempotency/owed-work";
import { createOwedWorkTask } from "@/api/lib/scheduler/tasks/owed-work";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { tokenRevocationFixture } from "@/api/tests/helpers/token-revocation";

import { withQueryPerfFixture } from "./fixture";
import { measureScheduledTaskReplay } from "./scheduled-task-replay";

const NOW = new Date("2026-12-24T00:00:00Z");
/** Every one of them owes work, so the run's walk visits each. */
const ORGANIZATIONS = Array.from({ length: 50 }, (_unused, index) => {
  const suffix = String(index).padStart(12, "0");
  return {
    id: toSafeId<"organization">(`01990000-00f3-7000-8000-${suffix}`),
    workspaceId: toSafeId<"workspace">(`01990000-00f4-7000-8000-${suffix}`),
  };
});
/** Organizations with a little due work beside the one with the backlog. */
const OTHERS_WITH_DUE_WORK = 5;
const DUE_ROWS_OF_ANOTHER = 2;
const EXPIRED_ROWS = 5;
/** About what a provider's token takes once encrypted. */
const TOKEN = Buffer.alloc(768, 1).toString("base64");

const done = async () => await Promise.resolve(Result.ok());
/** What the queue itself costs: each kind's own work belongs to its owner. */
const drainTask = createOwedWorkTask({
  upload_flows: defineOwedWork("upload_flows", done),
  version_diff: defineOwedWork("version_diff", done),
  list_comment_mention: defineOwedWork("list_comment_mention", done),
  mcp_token_revocation: defineOwedWork("mcp_token_revocation", done),
  task_assigned: defineOwedWork("task_assigned", done),
  task_comment_mention: defineOwedWork("task_comment_mention", done),
  task_comment: defineOwedWork("task_comment", done),
  document_comment_mention: defineOwedWork("document_comment_mention", done),
  held_upload: defineOwedWork("held_upload", done),
});

type OwedRows = {
  /** Rows in all, spread evenly over the organizations. */
  count: number;
  organizations: typeof ORGANIZATIONS;
  dueInMinutes: number;
  /** Minutes until the tokens among them have to leave. */
  keptForMinutes: number;
};

/** Each organization's rows alternate: token revocations, then work of a matter. */
const insertOwedRows = async (
  db: GatedTestDb,
  { count, organizations, dueInMinutes, keptForMinutes }: OwedRows,
) => {
  const tokens = {
    ...tokenRevocationFixture({
      userId: toSafeId<"user">("01990000-00f5-7000-8000-000000000001"),
      connectionId: createSafeId<"mcpUserConnection">(),
      connectorId: createSafeId<"mcpConnector">(),
    }),
    accessTokenEncrypted: TOKEN,
  };
  await db.execute(sql`INSERT INTO owed_work
    (kind, source_id, organization_id, payload, run_at, keep_until)
    SELECT
      CASE WHEN tokens THEN 'mcp_token_revocation' ELSE 'upload_flows' END,
      gen_random_uuid(),
      owner ->> 'id',
      CASE WHEN tokens
        THEN ${JSON.stringify(tokens)}::text::jsonb
        ELSE jsonb_build_object('entityId', gen_random_uuid(),
          'workspaceId', owner ->> 'workspaceId', 'fileName', 'Contract.docx')
      END,
      now() + make_interval(mins => ${dueInMinutes}::int),
      CASE WHEN tokens
        THEN now() + make_interval(mins => ${keptForMinutes}::int) END
    FROM (
      SELECT (n / ${organizations.length}::int) % 2 = 0 AS tokens,
        ${JSON.stringify(organizations)}::text::jsonb
          -> (n % ${organizations.length}::int) AS owner
      FROM generate_series(0, ${count - 1}::int) n
    ) row`);
};

const OWED_WORK_SCENARIOS = {
  /** A minute with nothing to do, beside work of many organizations. */
  idle: async (db: GatedTestDb, history: number) => {
    await insertOwedRows(db, {
      count: history,
      organizations: ORGANIZATIONS,
      dueInMinutes: 60,
      keptForMinutes: 600,
    });
  },
  /** One organization's backlog, a little work of others and tokens to remove. */
  backlog: async (db: GatedTestDb, history: number) => {
    await OWED_WORK_SCENARIOS.idle(db, history);
    await insertOwedRows(db, {
      count: history,
      organizations: ORGANIZATIONS.slice(0, 1),
      dueInMinutes: -60,
      keptForMinutes: 600,
    });
    await insertOwedRows(db, {
      count: OTHERS_WITH_DUE_WORK * DUE_ROWS_OF_ANOTHER,
      organizations: ORGANIZATIONS.slice(1, 1 + OTHERS_WITH_DUE_WORK),
      dueInMinutes: -30,
      keptForMinutes: 600,
    });
    await insertOwedRows(db, {
      count: EXPIRED_ROWS,
      organizations: ORGANIZATIONS.slice(-EXPIRED_ROWS),
      dueInMinutes: 60,
      keptForMinutes: -1,
    });
  },
};

const measureScenarios = async (
  db: GatedTestDb,
  openClient: GatedTestClientScope["openClient"],
) => {
  await db.insert(organization).values(
    ORGANIZATIONS.map(({ id }) => ({
      createdAt: NOW,
      id,
      name: "Owed work measurement",
      slug: id,
    })),
  );
  await db.insert(workspaces).values(
    ORGANIZATIONS.map(({ id, workspaceId }) => ({
      id: workspaceId,
      organizationId: id,
      name: "Owed work measurement",
      reference: workspaceId,
    })),
  );
  const measurements = [];
  for (const [scenario, seed] of Object.entries(OWED_WORK_SCENARIOS)) {
    for (const history of [1000, 10_000]) {
      // db-await-in-loop: each scenario starts from an empty queue.
      await db.execute(sql`TRUNCATE owed_work`);
      // db-await-in-loop: each history size is seeded on its own before its run is measured.
      await seed(db, history);
      // db-await-in-loop: each scenario gets current statistics before its run.
      await db.execute(sql`VACUUM ANALYZE owed_work`);
      // db-await-in-loop: one measured run per independently seeded history size.
      measurements.push({
        scenario,
        history,
        ...(await measureScheduledTaskReplay({
          openClient,
          label: `owed work (${scenario})`,
          task: drainTask,
          now: NOW,
        })),
      });
    }
  }
  return measurements;
};

/**
 * One run of the queue in each scenario beside 1,000 and 10,000 rows: a pair
 * of runs per scenario, the smaller size first.
 *
 * They run in a database of their own: the other jobs share one, and their
 * access checks would read the pages these organizations and matters fill,
 * even after the rows are gone.
 */
export const measureOwedWorkRunHistory = async () =>
  await withQueryPerfFixture({
    databaseUrl:
      process.env["DATABASE_URL"] ??
      panic("DATABASE_URL required for query perf"),
    profileId: "owed_work",
    run: async (db, _deadline, openClient) =>
      await measureScenarios(db, openClient),
  });
