// A write starts follow-up work it does not wait for, and names the scheduler
// task that does the same work from the committed rows. Each test here commits
// the write, never starts the follow-up, runs the named task and reads the
// result.

import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";

import type { rootDb } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import { searchProjectionRepairQueue } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createContactHandler } from "@/api/handlers/contacts/create";
import { createEntitiesHandler } from "@/api/handlers/entities/create";
import { createWorkspaceContactHandler } from "@/api/handlers/workspaces/contacts/create";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  REPAIR_SEARCH_PROJECTIONS_TASK,
  repairSearchProjections,
} from "@/api/lib/scheduler/tasks/search-projection-repair";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const DUE_AT = new Date("2026-12-24T00:00:00Z");

let testDb: TestDatabase;
let ids: TestIds;
let db: typeof rootDb;

// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  db = executeRowsDatabase(testDb);
}, 120_000);

afterAll(releaseRlsFixture);

const recordAuditEvent: AuditRecorder = async () => undefined;

const memberDb = () =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));

const saved = <T, E>(result: Result<T, E>): T =>
  Result.isError(result)
    ? panic("The write was refused", result.error)
    : result.value;

const runTask = async (name: string, task: SchedulerTask): Promise<void> => {
  const outcome = await task({
    db,
    dueAt: DueSlot.of({ nextRunAt: DUE_AT }),
    job: createLeasedSchedulerJobFixture({
      id: `test.${name}`,
      task: name,
      nextRunAt: DUE_AT,
    }),
    logger,
    payload: null,
    runId: createSafeId<"schedulerJobRun">(),
    scheduleContinuation: () => undefined,
    signal: new AbortController().signal,
  });
  if (outcome !== undefined) {
    saved(outcome);
  }
};

test("search finds a new document, contact and party after their flush was lost", async () => {
  const documentName = "Kupní smlouva Lipová";
  const contactName = "Ludmila Hrubešová";
  const { entityId, contactId } = await withLostCommitEffects(async () => {
    const document = saved(
      await Result.gen(() =>
        createEntitiesHandler({
          safeDb: memberDb(),
          workspaceId: ids.wsA1,
          userId: ids.userA1,
          recordAuditEvent,
          body: { name: documentName },
        }),
      ),
    );
    const contact = saved(
      await Result.gen(() =>
        createContactHandler({
          safeDb: memberDb(),
          organizationId: ids.orgA,
          userId: ids.userA1,
          recordAuditEvent,
          body: { type: "person", displayName: contactName },
        }),
      ),
    );
    saved(
      await Result.gen(() =>
        createWorkspaceContactHandler({
          safeDb: memberDb(),
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          recordAuditEvent,
          body: { contactId: contact.id, role: "witness" },
        }),
      ),
    );
    return { entityId: document.entityId, contactId: contact.id };
  });
  const sources = [entityId, contactId, ids.wsA1];
  const found = async () => {
    const { rows } = await testDb.execute<{ id: string }>(sql`
      SELECT entity_id::text AS id FROM search_documents
      WHERE entity_id = ${entityId} AND title = ${documentName}
      UNION ALL
      SELECT contact_id::text FROM contact_search_documents
      WHERE contact_id = ${contactId} AND title = ${contactName}
      UNION ALL
      SELECT workspace_id::text FROM workspace_search_documents
      WHERE workspace_id = ${ids.wsA1}
        AND strpos(searchable_text, ${contactName}) > 0
    `);
    return rows.map(({ id }) => id);
  };
  const owed = async () =>
    await testDb
      .select({ id: searchProjectionRepairQueue.sourceId })
      .from(searchProjectionRepairQueue)
      .where(inArray(searchProjectionRepairQueue.sourceId, sources));
  expect(await found()).toEqual([]);
  expect(new Set((await owed()).map(({ id }) => id))).toEqual(new Set(sources));

  await runTask(REPAIR_SEARCH_PROJECTIONS_TASK, repairSearchProjections);

  expect(await found()).toEqual(sources);
  expect(await owed()).toEqual([]);
});
