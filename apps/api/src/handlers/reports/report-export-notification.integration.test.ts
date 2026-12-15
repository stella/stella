import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  notifications,
  organizationSettings,
  reportExports,
  templates,
  workspaces,
} from "@/api/db/schema";
import type {
  ReportExportNotificationStatus,
  ReportExportStatus,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { notifyReportExportStatus } from "@/api/handlers/reports/report-export-notification";
import type { ReportExportNotificationEmail } from "@/api/handlers/reports/report-export-notification";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import { applicationRoleDatabase } from "@/api/tests/helpers/application-role-db";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const SENSITIVE_MARKERS = [
  "privileged legal content",
  "secret prompt text",
  "untrusted-client-name.docx",
] as const;
const FINALIZATION_SCOPED_DB_CALL = 3;

let testDb: TestDatabase;
let ids: TestIds;
const createdExportIds: SafeId<"reportExport">[] = [];
const createdUserIds: SafeId<"user">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  try {
    if (createdExportIds.length > 0) {
      await testDb
        .delete(notifications)
        .where(inArray(notifications.entityId, createdExportIds));
      await testDb
        .delete(reportExports)
        .where(inArray(reportExports.id, createdExportIds));
    }
    if (createdTemplateIds.length > 0) {
      await testDb
        .delete(templates)
        .where(inArray(templates.id, createdTemplateIds));
    }
    if (createdUserIds.length > 0) {
      await testDb.delete(user).where(inArray(user.id, createdUserIds));
    }
  } finally {
    await releaseRlsFixture();
  }
});

describe("report export status notifications", () => {
  test("claims concurrent delivery once without exposing report inputs", async () => {
    const requester = await createTestUser();
    const exportId = await createTestExport({
      notificationStatus: "pending",
      requestedBy: requester.id,
      status: "failed",
    });
    const recording = createRecordingDelivery();
    const options = {
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    };

    const results = await Promise.all([
      notifyReportExportStatus(options),
      notifyReportExportStatus(options),
    ]);

    expect(results.map(({ status }) => status).toSorted()).toEqual([
      "sent",
      "skipped",
    ]);
    expect(recording.deliveries).toEqual([
      {
        appUrl: `http://localhost:3000/workspaces/${ids.wsA1}/reports/${exportId}`,
        details: [],
        email: requester.email,
        lang: "cs",
        status: "failed",
      },
    ]);
    expectPrivacySafe(recording.deliveries);

    const row = await readNotificationState(exportId);
    expect(row?.notificationStatus).toBe("sent");
    expect(row?.notificationAttemptedAt).toBeInstanceOf(Date);
  });

  test("a requester outside the matter is told the outcome, not the matter's name", async () => {
    // The test requesters belong to no organization: what they can read now
    // decides what the email names, whatever the export row was pinned to.
    const requester = await createTestUser();
    const exportId = await createTestExport({
      notificationStatus: "pending",
      requestedBy: requester.id,
      status: "completed",
      templateRef: { type: "stored", templateId: await storedTemplate() },
    });
    const recording = createRecordingDelivery();
    const result = await notifyReportExportStatus({
      delivery: recording.delivery,
      detailsDb: detailsDbFor(requester.id),
      exportId,
      organizationId: ids.orgA,
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    });
    expect(result).toEqual({ status: "sent" });
    expect(recording.deliveries.map(({ details }) => details)).toEqual([[]]);
  });

  test("a member is told the report and matter by default, and neither once the organization keeps details out", async () => {
    const templateId = await storedTemplate();
    await setMemberEmailVerified(true);
    try {
      const notify = async () => {
        const exportId = await createTestExport({
          notificationStatus: "pending",
          requestedBy: ids.userA1,
          status: "completed",
          templateRef: { type: "stored", templateId },
        });
        const recording = createRecordingDelivery();
        const result = await notifyReportExportStatus({
          delivery: recording.delivery,
          detailsDb: detailsDbFor(ids.userA1),
          exportId,
          organizationId: ids.orgA,
          scopedDb: scopedDbFor({ userId: ids.userA1, workspaceId: ids.wsA1 }),
          userId: ids.userA1,
          workspaceId: ids.wsA1,
        });
        expect(result).toEqual({ status: "sent" });
        return recording.deliveries.map(({ details }) => details);
      };
      await setDetailsHidden(false);
      expect(await notify()).toEqual([
        [
          { field: "report", value: STORED_TEMPLATE_NAME },
          { field: "matter", value: await matterName() },
        ],
      ]);
      await setDetailsHidden(true);
      expect(await notify()).toEqual([null]);
    } finally {
      await setDetailsHidden(false);
      await setMemberEmailVerified(false);
    }
  });

  test("links a completed download to its persisted export", async () => {
    const requester = await createTestUser();
    const exportId = await createTestExport({
      notificationStatus: "pending",
      requestedBy: requester.id,
      status: "completed",
    });
    const recording = createRecordingDelivery();

    const result = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    });

    expect(result).toEqual({ status: "sent" });
    expect(recording.deliveries).toEqual([
      {
        appUrl: `http://localhost:3000/workspaces/${ids.wsA1}/reports/${exportId}`,
        details: [],
        email: requester.email,
        lang: "cs",
        status: "completed",
      },
    ]);
    expectPrivacySafe(recording.deliveries);
  });

  test("reports finalization failure without retrying after an update error", async () => {
    const requester = await createTestUser();
    const exportId = await createTestExport({
      notificationStatus: "pending",
      requestedBy: requester.id,
      status: "completed",
    });
    const recording = createRecordingDelivery();
    const scopedDb = failScopedDbCall(
      scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      FINALIZATION_SCOPED_DB_CALL,
    );

    const result = await notifyReportExportStatus({
      delivery: recording.delivery,
      detailsDb: detailsDbFor(requester.id),
      exportId,
      organizationId: ids.orgA,
      scopedDb,
      userId: requester.id,
      workspaceId: ids.wsA1,
    });
    const redelivery = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    });

    expect(result).toEqual({ status: "finalize_failed" });
    expect(redelivery).toEqual({ status: "skipped" });
    expect(recording.deliveries).toHaveLength(1);
    expect(await readNotificationState(exportId)).toEqual({
      notificationAttemptedAt: expect.any(Date),
      notificationStatus: "sending",
    });
  });

  test("reports finalization failure when no sending row is updated", async () => {
    const requester = await createTestUser();
    const exportId = await createTestExport({
      notificationStatus: "pending",
      requestedBy: requester.id,
      status: "completed",
    });
    const recording = createRecordingDelivery({
      onSend: async () => {
        await testDb
          .update(reportExports)
          .set({ notificationStatus: "delivery_failed" })
          .where(eq(reportExports.id, exportId));
      },
    });

    const result = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    });
    const redelivery = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    });

    expect(result).toEqual({ status: "finalize_failed" });
    expect(redelivery).toEqual({ status: "skipped" });
    expect(recording.deliveries).toHaveLength(1);
    expect(await readNotificationState(exportId)).toEqual({
      notificationAttemptedAt: expect.any(Date),
      notificationStatus: "delivery_failed",
    });
  });

  test("wrong requester and workspace cannot claim another export", async () => {
    const requester = await createTestUser();
    const otherUser = await createTestUser();
    const exportId = await createTestExport({
      notificationStatus: "pending",
      requestedBy: requester.id,
      status: "completed",
    });
    const recording = createRecordingDelivery();

    const wrongRequester = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(otherUser.id),
      scopedDb: scopedDbFor({ userId: otherUser.id, workspaceId: ids.wsA1 }),
      userId: otherUser.id,
      workspaceId: ids.wsA1,
    });
    const wrongWorkspace = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA2 }),
      userId: requester.id,
      workspaceId: ids.wsA2,
    });

    expect(wrongRequester).toEqual({ status: "skipped" });
    expect(wrongWorkspace).toEqual({ status: "skipped" });
    expect(recording.deliveries).toEqual([]);
    expect(await readNotificationState(exportId)).toEqual({
      notificationAttemptedAt: null,
      notificationStatus: "pending",
    });
  });

  test("does not claim a pending notification before the export is terminal", async () => {
    const requester = await createTestUser();
    const exportId = await createTestExport({
      notificationStatus: "pending",
      requestedBy: requester.id,
      status: "running",
    });
    const recording = createRecordingDelivery();

    const result = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    });

    expect(result).toEqual({ status: "skipped" });
    expect(recording.deliveries).toEqual([]);
    expect(await readNotificationState(exportId)).toEqual({
      notificationAttemptedAt: null,
      notificationStatus: "pending",
    });
  });

  test("does not redeliver a notification claimed before a worker crash", async () => {
    const requester = await createTestUser();
    const attemptedAt = new Date("2026-07-17T12:00:00.000Z");
    const exportId = await createTestExport({
      notificationAttemptedAt: attemptedAt,
      notificationStatus: "sending",
      requestedBy: requester.id,
      status: "completed",
    });
    const recording = createRecordingDelivery();

    const result = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    });

    expect(result).toEqual({ status: "skipped" });
    expect(recording.deliveries).toEqual([]);
    expect(await readNotificationState(exportId)).toEqual({
      notificationAttemptedAt: attemptedAt,
      notificationStatus: "sending",
    });
  });

  test("suppresses delivery when the requester email is unverified", async () => {
    const requester = await createTestUser({ emailVerified: false });
    const exportId = await createTestExport({
      notificationStatus: "pending",
      requestedBy: requester.id,
      status: "completed",
    });
    const recording = createRecordingDelivery();

    const result = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    });

    expect(result).toEqual({ status: "suppressed" });
    expect(recording.deliveries).toEqual([]);
    const row = await readNotificationState(exportId);
    expect(row?.notificationStatus).toBe("suppressed");
    expect(row?.notificationAttemptedAt).toBeInstanceOf(Date);
  });

  test("records an ambiguous delivery rejection without retrying", async () => {
    const requester = await createTestUser();
    const exportId = await createTestExport({
      notificationStatus: "pending",
      requestedBy: requester.id,
      status: "completed",
    });
    const recording = createRecordingDelivery({
      sendError: new Error("simulated transport rejection"),
    });

    const result = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    });
    const redelivery = await notifyReportExportStatus({
      delivery: recording.delivery,
      exportId,
      organizationId: ids.orgA,
      detailsDb: detailsDbFor(requester.id),
      scopedDb: scopedDbFor({ userId: requester.id, workspaceId: ids.wsA1 }),
      userId: requester.id,
      workspaceId: ids.wsA1,
    });

    expect(result).toEqual({ status: "delivery_failed" });
    expect(redelivery).toEqual({ status: "skipped" });
    expect(recording.deliveries).toEqual([
      {
        appUrl: `http://localhost:3000/workspaces/${ids.wsA1}/reports/${exportId}`,
        details: [],
        email: requester.email,
        lang: "cs",
        status: "completed",
      },
    ]);
    expectPrivacySafe(recording.deliveries);
    const row = await readNotificationState(exportId);
    expect(row?.notificationStatus).toBe("delivery_failed");
    expect(row?.notificationAttemptedAt).toBeInstanceOf(Date);
  });
});

type CreateTestUserOptions = {
  emailVerified?: boolean;
};

const createTestUser = async ({
  emailVerified = true,
}: CreateTestUserOptions = {}) => {
  const id = mintAuthProviderId<"user">();
  const email = `${id}@test.local`;
  await testDb.insert(user).values({
    email,
    emailVerified,
    id,
    name: "Report notification test user",
  });
  createdUserIds.push(id);
  return { email, id };
};

type CreateTestExportOptions = {
  notificationAttemptedAt?: Date;
  templateRef?:
    | { type: "builtin"; key: string }
    | { type: "stored"; templateId: SafeId<"template"> };
  notificationStatus: ReportExportNotificationStatus;
  requestedBy: SafeId<"user"> | null;
  status: ReportExportStatus;
};

/** The name of the matter the test exports live in. */
const matterName = async () => {
  const [row] = await testDb
    .select({ name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.id, ids.wsA1));
  return row?.name ?? "";
};

const STORED_TEMPLATE_NAME = "Quarterly matter status";
const createdTemplateIds: SafeId<"template">[] = [];

/** A template the organization stored, whose name an email may carry. */
const storedTemplate = async () => {
  const id = createSafeId<"template">();
  await testDb.insert(templates).values({
    id,
    organizationId: ids.orgA,
    name: STORED_TEMPLATE_NAME,
    fileName: "quarterly-matter-status.docx",
    s3Key: `${ids.orgA}/test/report-export-notification/${id}.docx`,
    sizeBytes: 1,
    scanState: "scanned",
    createdBy: ids.userA1,
  });
  createdTemplateIds.push(id);
  return id;
};

/** The fixture's member of the matter; its address starts unverified. */
const setMemberEmailVerified = async (verified: boolean) => {
  await testDb
    .update(user)
    .set({ emailVerified: verified })
    .where(eq(user.id, ids.userA1));
};

/** Reads under the user's membership as it stands, like a queued run's. */
const detailsDbFor = (userId: SafeId<"user">) =>
  createRootMembershipScopedDb(
    { organizationId: ids.orgA, userId },
    applicationRoleDatabase(testDb),
  );

/** The organization-wide choice to keep details out of emails and alerts. */
const setDetailsHidden = async (hidden: boolean) => {
  await testDb
    .insert(organizationSettings)
    .values({
      id: createSafeId<"organizationSettings">(),
      organizationId: ids.orgA,
      notificationDetailsHidden: hidden,
    })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: { notificationDetailsHidden: hidden },
    });
};

const createTestExport = async ({
  notificationAttemptedAt,
  notificationStatus,
  requestedBy,
  status,
  templateRef = { type: "builtin", key: SENSITIVE_MARKERS[1] },
}: CreateTestExportOptions): Promise<SafeId<"reportExport">> => {
  const id = toSafeId<"reportExport">(Bun.randomUUIDv7());
  await testDb.execute(sql`
    insert into report_exports (
      id,
      workspace_id,
      requested_by,
      template_ref,
      layout,
      status,
      mode,
      error,
      notification_status,
      notification_lang,
      notification_attempted_at
    ) values (
      ${id},
      ${ids.wsA1},
      ${requestedBy},
      ${JSON.stringify(templateRef)}::text::jsonb,
      ${JSON.stringify({ type: "table", version: 1, marker: SENSITIVE_MARKERS[0] })}::text::jsonb,
      ${status},
      'download',
      ${SENSITIVE_MARKERS[2]},
      ${notificationStatus},
      'cs',
      ${notificationAttemptedAt ?? null}
    )
  `);
  createdExportIds.push(id);
  return id;
};

const scopedDbFor = ({
  userId,
  workspaceId,
}: {
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
}): ScopedDb =>
  driverScopedDb(createScopedDb(testDb, [workspaceId], ids.orgA, userId));

type CreateRecordingDeliveryOptions = {
  onSend?: (delivery: ReportExportNotificationEmail) => Promise<void>;
  sendError?: Error;
};

const createRecordingDelivery = ({
  onSend,
  sendError,
}: CreateRecordingDeliveryOptions = {}) => {
  const deliveries: ReportExportNotificationEmail[] = [];
  return {
    deliveries,
    delivery: {
      isConfigured: () => true,
      send: async (delivery: ReportExportNotificationEmail) => {
        deliveries.push(delivery);
        await onSend?.(delivery);
        if (sendError) {
          throw sendError;
        }
      },
    },
  };
};

const failScopedDbCall = (scopedDb: ScopedDb, callToFail: number): ScopedDb => {
  let callCount = 0;
  return async <T>(operation: (tx: Transaction) => Promise<T>) => {
    callCount += 1;
    if (callCount === callToFail) {
      throw new Error("simulated finalization update failure");
    }
    return await scopedDb(operation);
  };
};

const readNotificationState = async (id: SafeId<"reportExport">) =>
  await testDb.query.reportExports.findFirst({
    where: { id: { eq: id } },
    columns: {
      notificationAttemptedAt: true,
      notificationStatus: true,
    },
  });

const expectPrivacySafe = (
  deliveries: readonly ReportExportNotificationEmail[],
): void => {
  const serializedDelivery = JSON.stringify(deliveries);
  for (const marker of SENSITIVE_MARKERS) {
    expect(serializedDelivery).not.toContain(marker);
  }
};
