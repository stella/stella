import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { auditLogs } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
  ORGANIZATION_AUDIT_LOG_RESOURCE_ID,
} from "@/api/lib/audit-log";
import { AUDIT_LOG_EXPORT_CSV_HEADER } from "@/api/lib/audit-log-export";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import exportAuditLogs from "./export";

const RECORDED_AT = new Date("2026-07-16T12:00:00.000Z");

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

/** An update recorded as `userId`, then given what the row has to differ in. */
const recordUpdate = async (
  {
    organizationId = ids.orgA,
    resourceId,
    resourceType = AUDIT_RESOURCE_TYPE.WORKSPACE,
    userId = ids.userA1,
  }: {
    organizationId?: SafeId<"organization">;
    resourceId: string;
    resourceType?: "workspace" | "chat_thread";
    userId?: SafeId<"user">;
  },
  stored: Partial<typeof auditLogs.$inferInsert> = {},
) => {
  const record = createAuditRecorder({
    organizationId,
    workspaceId: null,
    userId,
    request: new Request("https://example.test/v1/matters"),
    server: null,
  });
  await database.transaction(async (tx) => {
    await record(tx, { action: AUDIT_ACTION.UPDATE, resourceId, resourceType });
  });
  await database
    .update(auditLogs)
    .set({ createdAt: RECORDED_AT, ...stored })
    .where(eq(auditLogs.resourceId, resourceId));
};

/** The export as its owner downloads it. */
const download = async () => {
  const actor = { organizationId: ids.orgA, userId: ids.userAdmin };
  const answer: unknown = await exportAuditLogs.handler(
    createTestHandlerContext<Parameters<typeof exportAuditLogs.handler>[0]>({
      audit: createAuditRecorder({
        ...actor,
        workspaceId: null,
        request: new Request("https://example.test/v1/audit-logs/export"),
        server: null,
      }),
      query: {},
      safeDb: createSafeDb(
        applicationRoleDatabase(database),
        [ids.wsA1, ids.wsA2],
        ids.orgA,
        ids.userAdmin,
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userAdmin },
    }),
  );
  return answer;
};

const recordedDownloads = async () =>
  await database
    .select({ resourceId: auditLogs.resourceId, userId: auditLogs.userId })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, ids.orgA),
        eq(auditLogs.action, AUDIT_ACTION.DOWNLOAD),
      ),
    );

test("the export lists the organization's own entries, newest first, without chat titles, and is recorded", async () => {
  const thread = Bun.randomUUIDv7();
  const matter = Bun.randomUUIDv7();
  // Stored before chat entries had a list of the fields they keep.
  await recordUpdate(
    { resourceId: thread, resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD },
    {
      changes: {
        title: { old: "Earlier title", new: "Later title" },
        chatModel: { old: "model_a", new: "model_b" },
      },
    },
  );
  await recordUpdate(
    { resourceId: matter, userId: ids.userB1 },
    { createdAt: new Date("2026-07-16T13:00:00.000Z") },
  );
  await recordUpdate({
    organizationId: ids.orgB,
    resourceId: Bun.randomUUIDv7(),
  });
  const member =
    (await database.query.user.findFirst({
      columns: { email: true, name: true },
      where: { id: { eq: ids.userA1 } },
    })) ?? panic("Member A1 is seeded");

  expect(await download()).toBe(
    [
      AUDIT_LOG_EXPORT_CSV_HEADER,
      // Someone outside the organization stays an id, without name or e-mail.
      `2026-07-16T13:00:00.000Z,${ids.userB1},,,update,workspace,${matter},,visible`,
      `2026-07-16T12:00:00.000Z,${ids.userA1},${member.name},${member.email},update,chat_thread,${thread},"{""chatModel"":{""new"":""model_b"",""old"":""model_a""}}",visible`,
    ].join("\n"),
  );
  expect(await recordedDownloads()).toEqual([
    { resourceId: ORGANIZATION_AUDIT_LOG_RESOURCE_ID, userId: ids.userAdmin },
  ]);
});

test("an export past the row limit is refused whole and records no download", async () => {
  await recordUpdate({ resourceId: Bun.randomUUIDv7() });
  await database.execute(sql`
    INSERT INTO ${auditLogs} (id, organization_id, user_id, action, resource_type, resource_id)
    SELECT gen_random_uuid(), organization_id, user_id, action, resource_type, resource_id
    FROM ${auditLogs}, generate_series(2, ${LIMITS.exportRowLimit}::int)
    WHERE organization_id = ${ids.orgA}
  `);
  const full = String(await download()).split("\n");
  expect(full).toHaveLength(LIMITS.exportRowLimit + 1);

  // That download is itself an entry, one more than an export holds.
  const refused = await download();
  expect(typeof refused === "string" ? "exported" : refused).toEqual({
    code: 413,
    response: {
      message: `The export exceeds ${LIMITS.exportRowLimit} rows. Narrow the filters and try again.`,
    },
  });
  expect(await recordedDownloads()).toHaveLength(1);
  await database
    .delete(auditLogs)
    .where(eq(auditLogs.organizationId, ids.orgA));
});
