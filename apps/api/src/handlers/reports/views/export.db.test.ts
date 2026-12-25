import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import { reportExports, workspaceViews } from "@/api/db/schema";
import {
  DD_REPORT_KEY,
  initBuiltinReportTemplates,
} from "@/api/handlers/reports/builtin-templates";
import exportReport from "@/api/handlers/reports/views/export";
import { createSafeId } from "@/api/lib/branded-types";
import * as queue from "@/api/lib/report-export-enqueue";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const LAYOUT = {
  type: "table",
  version: 1,
  filters: [],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
  columnOrder: [],
  columnPinning: [],
} satisfies typeof workspaceViews.$inferInsert.layout;

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  fixture = await getRlsFixture();
  await initBuiltinReportTemplates();
}, 120_000);
afterAll(async () => await releaseRlsFixture());

/** Starts an export whose queue fails once the export is in the given state. */
const exportWhileQueueFails = async (
  status: typeof reportExports.$inferSelect.status,
) => {
  const { testDb, ids } = fixture;
  const { orgA: organizationId, wsA1: workspaceId, userA1: userId } = ids;
  const scope = { organizationId, workspaceIds: [workspaceId], userId };
  const scopedDb = memberScopedDb(testDb, scope);
  const viewId = createSafeId<"workspaceView">();
  const ofView = eq(reportExports.viewId, viewId);
  await testDb.insert(workspaceViews).values({
    id: viewId,
    workspaceId,
    name: "Lease review",
    layout: LAYOUT,
    position: 0,
  });
  const enqueue = spyOn(queue, "enqueueReportExport").mockImplementation(
    committedEnqueue("enqueueReportExport", async ({ exportId }) => {
      await testDb
        .update(reportExports)
        .set({ status })
        .where(eq(reportExports.id, exportId));
      await Promise.reject(new DOMException("No answer", "TimeoutError"));
    }),
  );
  try {
    const answer: unknown = await exportReport.handler(
      createTestHandlerContext<Parameters<typeof exportReport.handler>[0]>({
        workspaceId,
        params: { workspaceId },
        body: {
          viewId,
          templateRef: { type: "builtin", key: DD_REPORT_KEY },
          mode: "download",
          format: "docx",
          aiNarrative: false,
        },
        request: new Request("https://example.test/reports/export"),
        user: { id: userId },
        session: { activeOrganizationId: organizationId },
        safeDb: memberSafeDb(testDb, scope),
        scopedDb,
        audit: () => undefined,
      }),
    );
    const stored = await testDb
      .select({
        id: reportExports.id,
        status: reportExports.status,
        error: reportExports.error,
        notificationStatus: reportExports.notificationStatus,
      })
      .from(reportExports)
      .where(ofView);
    return { answer, stored };
  } finally {
    enqueue.mockRestore();
    await testDb.delete(reportExports).where(ofView);
    await testDb.delete(workspaceViews).where(eq(workspaceViews.id, viewId));
  }
};

test("an export the queue did not take is failed", async () => {
  const { answer, stored } = await exportWhileQueueFails("queued");
  expect(answer).toMatchObject({ code: 500 });
  expect(stored).toMatchObject([
    {
      status: "failed",
      error: "Failed to enqueue the export.",
      notificationStatus: "suppressed",
    },
  ]);
});

test("an export that is already running goes on when the queue does not answer", async () => {
  const { answer, stored } = await exportWhileQueueFails("running");
  expect(stored).toMatchObject([
    { status: "running", error: null, notificationStatus: "pending" },
  ]);
  expect(answer).toEqual({ exportId: stored.at(0)?.id });
});

test("an export that ended while the queue did not answer is not started", async () => {
  const { answer, stored } = await exportWhileQueueFails("failed");
  expect(answer).toMatchObject({ code: 500 });
  expect(stored).toMatchObject([
    { status: "failed", error: null, notificationStatus: "pending" },
  ]);
});

test("an export is claimed by one worker only", async () => {
  const { testDb, ids } = fixture;
  const { orgA: organizationId, wsA1: workspaceId, userA1: userId } = ids;
  const scopedDb = memberScopedDb(testDb, {
    organizationId,
    workspaceIds: [workspaceId],
    userId,
  });
  const exportId = createSafeId<"reportExport">();
  await testDb.insert(reportExports).values({
    id: exportId,
    workspaceId,
    requestedBy: userId,
    templateRef: { type: "builtin", key: DD_REPORT_KEY },
    layout: LAYOUT,
    mode: "download",
    format: "docx",
    aiNarrative: false,
    status: "queued",
  });
  const claim = async () =>
    await scopedDb(
      async (tx) =>
        await queue.claimReportExport(tx, { exportId, workspaceId }),
    );
  try {
    expect([await claim(), await claim()]).toEqual([true, false]);
  } finally {
    await testDb.delete(reportExports).where(eq(reportExports.id, exportId));
  }
});
