import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import * as fc from "fast-check";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import type { DocumentCommentRef } from "@stll/api-contract/notifications";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import {
  chatThreads,
  chatThreadShares,
  comments,
  entities,
  notificationMutes,
  notifications,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  createScopedDb,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import publishAnnouncement, {
  createPublishAnnouncementEndpoint,
} from "@/api/handlers/notifications/announce";
import listNotifications from "@/api/handlers/notifications/list";
import markAllNotificationsRead from "@/api/handlers/notifications/read-all";
import markNotificationRead from "@/api/handlers/notifications/read-state/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";
import { toLiveNotification } from "@/api/lib/notifications/live-notifications";
import type { NotificationPointer } from "@/api/lib/notifications/notification-items";
import {
  createNotificationsInTransaction,
  fanOutNotifications,
  NOTIFICATION_INSERT_BATCH_SIZE,
  pingNotificationRecipients,
} from "@/api/lib/notifications/notifications";
import type { NewNotification } from "@/api/lib/notifications/notifications";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createPushDeliveryDeps } from "@/api/lib/push/push-delivery-worker";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });

type ListContext = Parameters<typeof listNotifications.handler>[0];
type ReadContext = Parameters<typeof markNotificationRead.handler>[0];
type ReadAllContext = Parameters<typeof markAllNotificationsRead.handler>[0];
type AnnounceContext = Parameters<typeof publishAnnouncement.handler>[0];

let testDb: TestDatabase;
let ids: TestIds;
const seeded: SafeId<"notification">[] = [];

/**
 * The fan-out path writes through the owner connection in production; the
 * structural seam lets the same code run against the embedded test database.
 */
const fanOutDb = () =>
  asTestRaw<Parameters<typeof fanOutNotifications>[1]>(testDb);

const seedNotification = async ({
  userId,
  organizationId,
  kind = NOTIFICATION_KIND.MENTION,
  idempotencyKey,
  readAt = null,
  workspaceId,
  // Its own item, unless the test says otherwise.
  entityId = createSafeId<"entity">(),
}: {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  kind?: NewNotification["kind"];
  idempotencyKey: string;
  readAt?: Date | null;
  workspaceId?: SafeId<"workspace">;
  entityId?: SafeId<"entity">;
}) => {
  const id = createSafeId<"notification">();
  await testDb.insert(notifications).values({
    id,
    userId,
    organizationId,
    kind,
    metadata: kind === NOTIFICATION_KIND.MENTION ? { actorName: "Ada" } : {},
    entityType: kind === NOTIFICATION_KIND.MENTION ? "entity" : null,
    entityId: kind === NOTIFICATION_KIND.MENTION ? entityId : null,
    workspaceId:
      workspaceId ?? (kind === NOTIFICATION_KIND.MENTION ? ids.wsA1 : null),
    idempotencyKey,
    readAt,
  });
  seeded.push(id);
  return id;
};

const contextFor = ({
  userId,
  organizationId,
}: {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
}) => {
  const recordAuditEvent = async () => undefined;
  return {
    // Membership mode, as request authentication builds it: notification
    // visibility depends on the recipient's live matter access.
    safeDb: createMembershipSafeDb(testDb, {
      organizationId,
      serverValidatedWorkspaceIds: [],
      userId,
    }),
    scopedDb: createMembershipScopedDb(testDb, {
      organizationId,
      serverValidatedWorkspaceIds: [],
      userId,
    }),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    memberRole: sessionMemberRole("owner"),
    getActiveWorkspaceIds: async () => [],
    getAccessibleWorkspaces: async () => [],
    getWorkspaceAccess: async () => null,
    getOrgAISettings: createTestOrgAISettingsGetter(),
    createAuditRecorder: () => recordAuditEvent,
    recordAuditEvent,
    request: new Request("https://example.test/v1/notifications"),
    route: "/v1/notifications" satisfies ApiRoutePath,
  };
};

const listAs = async (
  actor: { userId: SafeId<"user">; organizationId: SafeId<"organization"> },
  query: ListContext["query"] = {},
) => {
  const result = await listNotifications.handler(
    asTestRaw<ListContext>({ ...contextFor(actor), query }),
  );
  if (!("items" in result)) {
    return expect.unreachable(`list failed: ${JSON.stringify(result)}`);
  }
  return result;
};

let unreadA1: SafeId<"notification">;
let readA1: SafeId<"notification">;
let otherOrgA1: SafeId<"notification">;
let otherUser: SafeId<"notification">;

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

// Every test starts from these four rows alone, whatever ran before it.
beforeEach(async () => {
  unreadA1 = await seedNotification({
    userId: ids.userA1,
    organizationId: ids.orgA,
    idempotencyKey: "test:unread-a1",
    entityId: ids.entityA1,
  });
  readA1 = await seedNotification({
    userId: ids.userA1,
    organizationId: ids.orgA,
    kind: NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED,
    idempotencyKey: "test:read-a1",
    readAt: new Date(),
  });
  // Same person, a different firm: must never appear while working in org A.
  otherOrgA1 = await seedNotification({
    userId: ids.userA1,
    organizationId: ids.orgB,
    idempotencyKey: "test:other-org-a1",
    workspaceId: ids.wsB1,
  });
  // Somebody else entirely, in the same firm.
  otherUser = await seedNotification({
    userId: ids.userA2,
    organizationId: ids.orgA,
    idempotencyKey: "test:other-user",
    workspaceId: ids.wsA2,
  });
});

afterEach(async () => {
  await testDb
    .delete(notifications)
    .where(inArray(notifications.id, seeded.splice(0)));
});

afterAll(async () => {
  await releaseRlsFixture();
});

describe("notification list scoping", () => {
  test("answers with the caller's own rows in their active organization", async () => {
    const page = await listAs({
      userId: ids.userA1,
      organizationId: ids.orgA,
    });
    const returned = page.items.map(({ id }) => id);

    expect(returned).toContain(unreadA1);
    expect(returned).toContain(readA1);
    expect(returned).not.toContain(otherOrgA1);
    expect(returned).not.toContain(otherUser);
  });

  test("answers with the matter a pointer lives in, and none without one", async () => {
    const page = await listAs({
      userId: ids.userA1,
      organizationId: ids.orgA,
    });
    const mention = page.items.find(({ id }) => id === unreadA1);
    const pointerless = page.items.find(({ id }) => id === readA1);

    // Every target route is /workspaces/:workspaceId/..., so the entity id
    // alone is not addressable: without this the client can render no link.
    expect(mention?.entityType).toBe("entity");
    expect(mention?.entityId).toBe(ids.entityA1);
    expect(mention?.workspaceId).toBe(ids.wsA1);
    expect(pointerless?.workspaceId).toBeNull();
  });

  test("switching organizations switches the feed", async () => {
    const page = await listAs({
      userId: ids.userA1,
      organizationId: ids.orgB,
    });
    const returned = page.items.map(({ id }) => id);

    expect(returned).toContain(otherOrgA1);
    expect(returned).not.toContain(unreadA1);
  });

  test("another user's rows are invisible even inside the same organization", async () => {
    const page = await listAs({
      userId: ids.userA2,
      organizationId: ids.orgA,
    });
    const returned = page.items.map(({ id }) => id);

    expect(returned).toContain(otherUser);
    expect(returned).not.toContain(unreadA1);
    expect(returned).not.toContain(readA1);
  });

  test("RLS refuses a row addressed to somebody else", async () => {
    const foreignInsert = await Result.tryPromise(
      async () =>
        await createScopedDb(
          testDb,
          [],
          ids.orgA,
          ids.userA1,
        )(async (tx) => {
          await tx.insert(notifications).values({
            id: createSafeId<"notification">(),
            userId: ids.userA2,
            organizationId: ids.orgA,
            kind: NOTIFICATION_KIND.ANNOUNCEMENT,
            metadata: { title: "smuggled" },
            entityType: null,
            entityId: null,
            idempotencyKey: "test:rls-refusal",
          });
        }),
    );

    expect(Result.isError(foreignInsert)).toBe(true);
    const wrote = await testDb
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.idempotencyKey, "test:rls-refusal"));
    expect(wrote).toHaveLength(0);
  });

  test("RLS hides the caller's own rows from another organization's scope", async () => {
    // Not the handler's organization filter: this reads the row by primary key
    // through a scoped connection, so only the policy can be hiding it.
    const rows = await createScopedDb(
      testDb,
      [],
      ids.orgA,
      ids.userA1,
    )(
      async (tx) =>
        await tx
          .select({ id: notifications.id })
          .from(notifications)
          .where(eq(notifications.id, otherOrgA1)),
    );

    expect(rows).toHaveLength(0);
  });

  test("RLS refuses a row filed against another organization", async () => {
    const foreignOrgInsert = await Result.tryPromise(
      async () =>
        await createScopedDb(
          testDb,
          [],
          ids.orgA,
          ids.userA1,
        )(async (tx) => {
          await tx.insert(notifications).values({
            id: createSafeId<"notification">(),
            userId: ids.userA1,
            organizationId: ids.orgB,
            kind: NOTIFICATION_KIND.ANNOUNCEMENT,
            metadata: { title: "wrong firm" },
            entityType: null,
            entityId: null,
            idempotencyKey: "test:rls-org-refusal",
          });
        }),
    );

    expect(Result.isError(foreignOrgInsert)).toBe(true);
    const wrote = await testDb
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.idempotencyKey, "test:rls-org-refusal"));
    expect(wrote).toHaveLength(0);
  });

  test("rejects a cursor it did not issue", async () => {
    const result = await listNotifications.handler(
      asTestRaw<ListContext>({
        ...contextFor({ userId: ids.userA1, organizationId: ids.orgA }),
        query: { cursor: "not-a-cursor" },
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Invalid cursor" },
    });
  });
});

describe("unread count", () => {
  test("counts only this user's unread rows in this organization", async () => {
    const page = await listAs({
      userId: ids.userA1,
      organizationId: ids.orgA,
    });

    // unreadA1 only: readA1 is read, otherOrgA1 is another org, otherUser is
    // another person.
    expect(page.unreadCount).toBe(1);
  });

  test("reading one row lowers the count and is idempotent", async () => {
    const id = await seedNotification({
      userId: ids.userA1,
      organizationId: ids.orgA,
      idempotencyKey: "test:read-twice",
    });
    const actor = { userId: ids.userA1, organizationId: ids.orgA };
    const before = await listAs(actor);

    const first = await markNotificationRead.handler(
      asTestRaw<ReadContext>({
        ...contextFor(actor),
        params: { notificationId: id },
      }),
    );
    const second = await markNotificationRead.handler(
      asTestRaw<ReadContext>({
        ...contextFor(actor),
        params: { notificationId: id },
      }),
    );

    expect(first).toEqual({ unreadCount: before.unreadCount - 1 });
    expect(second).toEqual({ unreadCount: before.unreadCount - 1 });
  });

  test("reading somebody else's notification is a 404, not a write", async () => {
    const result = await markNotificationRead.handler(
      asTestRaw<ReadContext>({
        ...contextFor({ userId: ids.userA1, organizationId: ids.orgA }),
        params: { notificationId: otherUser },
      }),
    );

    expect(result).toEqual({
      code: 404,
      response: { message: "Notification not found" },
    });
    const [row] = await testDb
      .select({ readAt: notifications.readAt })
      .from(notifications)
      .where(eq(notifications.id, otherUser));
    expect(row?.readAt).toBeNull();
  });

  test("read-all clears this organization only", async () => {
    const actor = { userId: ids.userA1, organizationId: ids.orgA };
    await seedNotification({
      userId: ids.userA1,
      organizationId: ids.orgA,
      idempotencyKey: "test:read-all-target",
    });

    const result = await markAllNotificationsRead.handler(
      asTestRaw<ReadAllContext>(contextFor(actor)),
    );

    expect(result).toEqual({ markedCount: expect.any(Number), unreadCount: 0 });
    expect(await listAs(actor)).toMatchObject({ unreadCount: 0 });
    // The other firm's badge is untouched.
    expect(
      await listAs({ userId: ids.userA1, organizationId: ids.orgB }),
    ).toMatchObject({ unreadCount: 1 });
  });
});

describe("a stored notification of a retired kind", () => {
  test("neither is one of a live kind that points at a retired entity", async () => {
    const actor = { userId: ids.userA1, organizationId: ids.orgA };
    const mixed = createSafeId<"notification">();
    await testDb.insert(notifications).values({
      id: mixed,
      ...actor,
      kind: "mention",
      metadata: {},
      entityType: "flow_run",
      entityId: createSafeId<"flowRun">(),
      workspaceId: ids.wsA1,
      idempotencyKey: "test:retired-entity",
    });
    seeded.push(mixed);

    const page = await listAs(actor);
    expect(page.items.map(({ id }) => id)).not.toContain(mixed);
    expect(page.unreadCount).toBe(1);
  });

  test("is not listed, counted, marked read or delivered, and keeps its row", async () => {
    const actor = { userId: ids.userA1, organizationId: ids.orgA };
    const retired = createSafeId<"notification">();
    await testDb.insert(notifications).values({
      id: retired,
      ...actor,
      kind: "flow_run_completed",
      metadata: {},
      entityType: "flow_run",
      entityId: createSafeId<"flowRun">(),
      workspaceId: ids.wsA1,
      idempotencyKey: "test:retired-kind",
    });
    seeded.push(retired);

    const page = await listAs(actor);
    expect(page.items.map(({ id }) => id)).not.toContain(retired);
    // unreadA1 only, as without the retired row.
    expect(page.unreadCount).toBe(1);
    // A client that still holds its id.
    expect(
      await markNotificationRead.handler(
        asTestRaw<ReadContext>({
          ...contextFor(actor),
          params: { notificationId: retired },
        }),
      ),
    ).toEqual({ code: 404, response: { message: "Notification not found" } });
    expect(
      await markAllNotificationsRead.handler(
        asTestRaw<ReadAllContext>(contextFor(actor)),
      ),
    ).toEqual({ markedCount: 1, unreadCount: 0 });

    const [row] = await testDb
      .select()
      .from(notifications)
      .where(eq(notifications.id, retired));
    expect(row).toMatchObject({ kind: "flow_run_completed", readAt: null });
    expect(toLiveNotification(row ?? panic("Missing stored row"))).toBeNull();
  });
});

describe("fanOutNotifications", () => {
  test("a mention filed for somebody else keeps the comment's matter", async () => {
    // The producer writes the matter it validated the mention against, and it
    // survives the fan-out to the recipient's feed unchanged: this is the
    // whole deep link, and it names a matter the recipient is a member of.
    const row: NewNotification = {
      kind: NOTIFICATION_KIND.MENTION,
      metadata: { actorName: "Ada" },
      entityType: "entity",
      entityId: ids.entityA1,
      workspaceId: ids.wsA1,
      commentId: null,
      organizationId: ids.orgA,
      userId: ids.userA1,
      idempotencyKey: "test:mention-workspace",
    };

    await fanOutNotifications([row], fanOutDb());

    const written = await testDb
      .select({ id: notifications.id, workspaceId: notifications.workspaceId })
      .from(notifications)
      .where(eq(notifications.idempotencyKey, "test:mention-workspace"));
    seeded.push(...written.map(({ id }) => id));
    expect(written.map(({ workspaceId }) => workspaceId)).toEqual([ids.wsA1]);

    const page = await listAs({ userId: ids.userA1, organizationId: ids.orgA });
    const listed = page.items.find(({ id }) => id === written.at(0)?.id);
    expect(listed?.workspaceId).toBe(ids.wsA1);
  });

  test("an idempotency key replayed for the same user writes one row", async () => {
    const row: NewNotification = {
      kind: NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED,
      metadata: {},
      entityType: "report_export",
      entityId: createSafeId<"reportExport">(),
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      userId: ids.userA1,
      idempotencyKey: "test:dedupe",
    };

    await fanOutNotifications([row], fanOutDb());
    await fanOutNotifications([row], fanOutDb());

    const written = await testDb
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.idempotencyKey, "test:dedupe"));
    expect(written).toHaveLength(1);
    seeded.push(...written.map(({ id }) => id));
  });

  test("the same key for two people is two rows", async () => {
    const shared = {
      kind: NOTIFICATION_KIND.ANNOUNCEMENT,
      metadata: { title: "Maintenance window" },
      entityType: null,
      entityId: null,
      workspaceId: null,
      organizationId: ids.orgA,
      idempotencyKey: "test:shared-announcement",
    } as const;

    await fanOutNotifications(
      [
        { ...shared, userId: ids.userA1 },
        { ...shared, userId: ids.userA2 },
      ],
      fanOutDb(),
    );

    const written = await testDb
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.idempotencyKey, "test:shared-announcement"));
    expect(written).toHaveLength(2);
    seeded.push(...written.map(({ id }) => id));
  });

  test("a fan-out larger than one batch still writes every row", async () => {
    // Two users is all the fixture has, so drive the batching with a batch
    // size of one row per statement by writing distinct keys.
    const count = 3;
    const rows: NewNotification[] = Array.from(
      { length: count },
      (_, index) => ({
        kind: NOTIFICATION_KIND.ANNOUNCEMENT,
        metadata: { title: "Batched" },
        entityType: null,
        entityId: null,
        workspaceId: null,
        organizationId: ids.orgA,
        userId: index % 2 === 0 ? ids.userA1 : ids.userA2,
        idempotencyKey: `test:batch:${index}`,
      }),
    );

    await fanOutNotifications(rows, fanOutDb());

    const written = await testDb
      .select({ id: notifications.id, key: notifications.idempotencyKey })
      .from(notifications)
      .where(
        inArray(
          notifications.idempotencyKey,
          rows.map(({ idempotencyKey }) => idempotencyKey),
        ),
      );
    expect(written).toHaveLength(count);
    expect(NOTIFICATION_INSERT_BATCH_SIZE).toBeGreaterThan(0);
    seeded.push(...written.map(({ id }) => id));
  });

  test("a batch that fails leaves nobody filed before it without an alert", async () => {
    const rows: NewNotification[] = Array.from(
      { length: NOTIFICATION_INSERT_BATCH_SIZE + 1 },
      (_, index) => ({
        kind: NOTIFICATION_KIND.MENTION,
        metadata: { actorName: "Ada" },
        entityType: "entity",
        entityId: ids.entityA1,
        workspaceId: ids.wsA1,
        commentId: null,
        organizationId: ids.orgA,
        userId: ids.userA1,
        idempotencyKey: `test:interrupted:${index}`,
      }),
    );
    const database = fanOutDb();
    let batches = 0;
    const alerted: string[] = [];
    const recordAlerts: Parameters<typeof fanOutNotifications>[2] = (pings) => {
      alerted.push(
        ...pings.flatMap(({ pushNotificationIds }) => pushNotificationIds),
      );
    };

    const interrupted = await rejectionOf(
      fanOutNotifications(
        rows,
        {
          transaction: async (write) => {
            batches += 1;
            return batches === 2
              ? panic("the second batch is lost")
              : await database.transaction(write);
          },
        },
        recordAlerts,
      ),
    );
    expect(interrupted).toMatchObject({ message: "the second batch is lost" });
    expect(alerted).toHaveLength(NOTIFICATION_INSERT_BATCH_SIZE);

    await fanOutNotifications(rows, database, recordAlerts);

    const written = await testDb
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        inArray(
          notifications.idempotencyKey,
          rows.map(({ idempotencyKey }) => idempotencyKey),
        ),
      );
    seeded.push(...written.map(({ id }) => id));
    expect(written).toHaveLength(rows.length);
    expect(alerted.toSorted()).toEqual(written.map(({ id }) => id).toSorted());
  });
});

describe("announcements", () => {
  const announceAs = async (
    userId: SafeId<"user">,
    operatorUserIds: string | undefined,
  ) =>
    await createPublishAnnouncementEndpoint({
      getOperatorUserIds: () => operatorUserIds,
      maxRecipients: LIMITS.announcementRecipientsMax,
      fanOut: async (rows) => await fanOutNotifications(rows, fanOutDb()),
    }).handler(
      asTestRaw<AnnounceContext>({
        ...contextFor({ userId, organizationId: ids.orgA }),
        body: { title: "Scheduled maintenance", announcementKey: "k1" },
      }),
    );

  test("report a configuration error when no operator is configured", async () => {
    // Never silently dead: an unconfigured deployment says so rather than
    // accepting the request and dropping it.
    expect(await announceAs(ids.userA1, undefined)).toMatchObject({
      code: 500,
    });
    expect(await announceAs(ids.userA1, "   ")).toMatchObject({ code: 500 });
  });

  test("refuse a caller the allowlist does not name", async () => {
    expect(await announceAs(ids.userA1, ids.userAdmin)).toEqual({
      code: 403,
      response: { message: "Announcements require operator authorization" },
    });
  });

  test("the default endpoint reads the deployment's own configuration", async () => {
    // The shipped handler is wired to the env rather than to a fixture, so an
    // unconfigured test environment must reach the configuration branch.
    expect(
      await publishAnnouncement.handler(
        asTestRaw<AnnounceContext>({
          ...contextFor({ userId: ids.userA1, organizationId: ids.orgA }),
          body: { title: "Hello", announcementKey: "k2" },
        }),
      ),
    ).toMatchObject({ code: 500 });
  });

  test("an operator's broadcast reaches the firm and names its publisher", async () => {
    const recorded: AuditEvent[] = [];
    const context = contextFor({
      userId: ids.userAdmin,
      organizationId: ids.orgA,
    });
    const result = await createPublishAnnouncementEndpoint({
      getOperatorUserIds: () => ids.userAdmin,
      maxRecipients: LIMITS.announcementRecipientsMax,
      fanOut: async (rows) => await fanOutNotifications(rows, fanOutDb()),
    }).handler(
      asTestRaw<AnnounceContext>({
        ...context,
        recordAuditEvent: async (_tx: unknown, event: AuditEvent) => {
          recorded.push(event);
        },
        body: { title: "Scheduled maintenance", announcementKey: "k3" },
      }),
    );

    const key = `announcement:${ids.orgA}:k3`;
    const written = await testDb
      .select({ id: notifications.id, userId: notifications.userId })
      .from(notifications)
      .where(eq(notifications.idempotencyKey, key));
    seeded.push(...written.map(({ id }) => id));

    expect(result).toEqual({ recipientCount: written.length });
    expect(written.length).toBeGreaterThan(0);

    // The rows say who received the announcement; only the audit event says
    // who published it.
    expect(recorded).toEqual([
      {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.ANNOUNCEMENT,
        resourceId: key,
        workspaceId: null,
        metadata: {
          title: "Scheduled maintenance",
          recipientCount: written.length,
        },
      },
    ]);
  });
});

describe("notifications follow matter access", () => {
  // userA2 is an ordinary member of wsA2 only, so wsA1 stands for a matter the
  // recipient is not (or no longer) a member of.
  const actor = () => ({ userId: ids.userA2, organizationId: ids.orgA });

  test("a row pointing into an inaccessible matter is not listed, counted, or marked read", async () => {
    const hidden = await seedNotification({
      userId: ids.userA2,
      organizationId: ids.orgA,
      idempotencyKey: "test:matter-access-hidden",
      workspaceId: ids.wsA1,
    });
    const visible = await seedNotification({
      userId: ids.userA2,
      organizationId: ids.orgA,
      idempotencyKey: "test:matter-access-visible",
      workspaceId: ids.wsA2,
    });

    const before = await listAs(actor());
    const listedIds = before.items.map(({ id }) => id);
    expect(listedIds).toContain(visible);
    expect(listedIds).not.toContain(hidden);

    await markAllNotificationsRead.handler(
      asTestRaw<ReadAllContext>(contextFor(actor())),
    );

    const rows = await testDb
      .select({ id: notifications.id, readAt: notifications.readAt })
      .from(notifications)
      .where(inArray(notifications.id, [hidden, visible]));
    const readAtById = new Map(rows.map(({ id, readAt }) => [id, readAt]));
    expect(readAtById.get(visible)).not.toBeNull();
    // Marking everything read does not reach a row the recipient cannot see.
    expect(readAtById.get(hidden)).toBeNull();
  });
});

/** Whether the organization has the lists feature. */
const setListsEnabled = (enabled: boolean) => {
  testState.setConfig("FEATURE_LEGAL_LISTS", true);
  testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
    [LEGAL_LISTS_FEATURE_ID]: enabled
      ? [{ type: "organization", organizationId: ids.orgA }]
      : [],
  });
};

/** A comment by userA1 on an item of the lists, with a mention of userA2. */
const mentionOnListItem = async () => {
  const entityId = createSafeId<"entity">();
  const commentId = createSafeId<"comment">();
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA2,
    kind: "task",
    listItemType: "fact",
    name: "Delivery date",
  });
  await testDb.insert(comments).values({
    id: commentId,
    workspaceId: ids.wsA2,
    entityId,
    body: "Please check, @Bob",
    authorId: ids.userA1,
  });
  const idempotencyKey = `test:list-item-mention:${commentId}`;
  await fanOutNotifications(
    [
      {
        kind: NOTIFICATION_KIND.MENTION,
        metadata: { actorName: "Ada" },
        entityType: "entity",
        entityId,
        workspaceId: ids.wsA2,
        commentId,
        organizationId: ids.orgA,
        userId: ids.userA2,
        idempotencyKey,
      },
    ],
    fanOutDb(),
  );
  const [row] = await testDb
    .select({ id: notifications.id })
    .from(notifications)
    .where(eq(notifications.idempotencyKey, idempotencyKey));
  const id = row?.id ?? panic("the mention was not filed");
  seeded.push(id);
  return { entityId, id };
};

const readAtOf = async (id: SafeId<"notification">) => {
  const [row] = await testDb
    .select({ readAt: notifications.readAt })
    .from(notifications)
    .where(eq(notifications.id, id));
  return row?.readAt;
};

describe("a notification about a comment follows the comment's item", () => {
  const actor = () => ({ userId: ids.userA2, organizationId: ids.orgA });
  // A feature is granted only to a member who proved their address.
  const setEmailVerified = async (emailVerified: boolean) => {
    await testDb
      .update(user)
      .set({ emailVerified })
      .where(eq(user.id, ids.userA2));
  };
  testState.beforeAll(async () => {
    await setEmailVerified(true);
  });
  afterAll(async () => {
    await setEmailVerified(false);
  });

  test("while the item's feature is off it is not listed, counted or marked read, and one about no comment is unaffected", async () => {
    setListsEnabled(true);
    const { entityId, id: aboutItem } = await mentionOnListItem();
    const plain = await seedNotification({
      ...actor(),
      idempotencyKey: "test:no-comment",
      workspaceId: ids.wsA2,
    });

    const open = await listAs(actor());
    const openIds = open.items.map(({ id }) => id);
    expect(openIds).toContain(aboutItem);
    expect(openIds).toContain(plain);

    setListsEnabled(false);
    const closed = await listAs(actor());
    const closedIds = closed.items.map(({ id }) => id);
    expect(closedIds).not.toContain(aboutItem);
    expect(closedIds).toContain(plain);
    expect(closed.unreadCount).toBe(open.unreadCount - 1);

    await markAllNotificationsRead.handler(
      asTestRaw<ReadAllContext>(contextFor(actor())),
    );
    expect(await readAtOf(plain)).toBeInstanceOf(Date);
    expect(await readAtOf(aboutItem)).toBeNull();

    // Switched on again, it is there as it was: still unread.
    setListsEnabled(true);
    const reopened = await listAs(actor());
    expect(reopened.unreadCount).toBe(1);
    await markNotificationRead.handler(
      asTestRaw<ReadContext>({
        ...contextFor(actor()),
        params: { notificationId: aboutItem },
      }),
    );
    expect(await readAtOf(aboutItem)).toBeInstanceOf(Date);

    // An item that becomes a plain task takes its notifications along.
    setListsEnabled(false);
    await testDb
      .update(entities)
      .set({ listItemType: null })
      .where(eq(entities.id, entityId));
    expect((await listAs(actor())).items.map(({ id }) => id)).toContain(
      aboutItem,
    );
    await testDb.delete(entities).where(eq(entities.id, entityId));
    expect((await listAs(actor())).items.map(({ id }) => id)).not.toContain(
      aboutItem,
    );
  });
});

describe("a notification about a comment in a chat follows the chat", () => {
  const actor = () => ({ userId: ids.userA2, organizationId: ids.orgA });

  test("who reads the chat sees it whatever the lists feature is, and nobody else does", async () => {
    setListsEnabled(false);
    const { unreadCount: before } = await listAs(actor());
    const threadId = createSafeId<"chatThread">();
    const commentId = createSafeId<"comment">();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "Limitation periods",
    });
    await testDb.insert(chatThreadShares).values({
      threadId,
      organizationId: ids.orgA,
      role: "view",
      invitedByUserId: ids.userA1,
      targetKind: "member",
      userId: ids.userA2,
    });
    await testDb.insert(comments).values({
      id: commentId,
      threadId,
      messageId: createSafeId<"chatMessage">(),
      body: "Please check, @Bob",
      authorId: ids.userA1,
    });
    const idempotencyKey = `test:chat-comment:${commentId}`;
    await fanOutNotifications(
      [
        {
          kind: NOTIFICATION_KIND.CHAT_COMMENT,
          metadata: { actorName: "Ada" },
          entityType: "chat_thread",
          entityId: threadId,
          workspaceId: null,
          commentId,
          organizationId: ids.orgA,
          userId: ids.userA2,
          idempotencyKey,
        },
      ],
      fanOutDb(),
    );
    const [filed] = await testDb
      .select({
        id: notifications.id,
        gate: notifications.entityFeatureGate,
        gatedBy: notifications.entityFeatureWorkspaceIds,
      })
      .from(notifications)
      .where(eq(notifications.idempotencyKey, idempotencyKey));
    const row = filed ?? panic("the chat comment was not filed");
    seeded.push(row.id);
    expect({ gate: row.gate, gatedBy: row.gatedBy }).toEqual({
      gate: "open",
      gatedBy: [],
    });

    const shown = await listAs(actor());
    expect(shown.items.map(({ id }) => id)).toContain(row.id);
    expect(shown.unreadCount).toBe(before + 1);

    await testDb
      .delete(chatThreadShares)
      .where(eq(chatThreadShares.threadId, threadId));
    const withdrawn = await listAs(actor());
    expect(withdrawn.items.map(({ id }) => id)).not.toContain(row.id);
    expect(withdrawn.unreadCount).toBe(before);

    await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
  });
});

describe("the stored gate of a notification", () => {
  const gateOf = async (id: SafeId<"notification">) => {
    const [row] = await testDb
      .select({ gate: notifications.entityFeatureGate })
      .from(notifications)
      .where(eq(notifications.id, id));
    return row?.gate;
  };

  test("is derived again when the comment or the gate is written, and not when it is only read or emailed", async () => {
    const { id } = await mentionOnListItem();
    const [row] = await testDb
      .select({ commentId: notifications.commentId })
      .from(notifications)
      .where(eq(notifications.id, id));
    const commentId = row?.commentId ?? panic("the mention names no comment");
    const write = async (values: Partial<typeof notifications.$inferInsert>) =>
      await testDb
        .update(notifications)
        .set(values)
        .where(eq(notifications.id, id));
    expect(await gateOf(id)).toBe("legal-lists");

    await write({ entityFeatureGate: "open" });
    expect(await gateOf(id)).toBe("legal-lists");
    await write({ commentId: null });
    expect(await gateOf(id)).toBe("open");
    await write({ commentId });
    expect(await gateOf(id)).toBe("legal-lists");

    // A stored gate no write derived shows which writes derive it.
    await testDb.execute(
      sql`ALTER TABLE notifications DISABLE TRIGGER entity_feature_gate_write`,
    );
    try {
      await write({ entityFeatureGate: "open" });
    } finally {
      await testDb.execute(
        sql`ALTER TABLE notifications ENABLE TRIGGER entity_feature_gate_write`,
      );
    }
    const at = new Date("2026-11-02T08:30:00.000Z");
    await write({ readAt: at });
    await write({ emailClaimedAt: at });
    await write({ emailClaimedAt: null });
    expect(await gateOf(id)).toBe("open");
    await write({ commentId });
    expect(await gateOf(id)).toBe("legal-lists");
  });
});

describe("push alerts for committed notifications", () => {
  const mention = (idempotencyKey: string): NewNotification => ({
    kind: NOTIFICATION_KIND.MENTION,
    metadata: { actorName: "Ada" },
    entityType: "entity",
    entityId: ids.entityA1,
    workspaceId: ids.wsA1,
    commentId: null,
    userId: ids.userA1,
    organizationId: ids.orgA,
    idempotencyKey,
  });

  const exportReady = (idempotencyKey: string): NewNotification => ({
    kind: NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED,
    metadata: {},
    entityType: "report_export",
    entityId: createSafeId<"reportExport">(),
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    organizationId: ids.orgA,
    idempotencyKey,
  });

  const fileAsRecipient = async (rows: readonly NewNotification[]) =>
    await createScopedDb(
      testDb,
      [ids.wsA1],
      ids.orgA,
      ids.userA1,
    )(
      async (tx) =>
        await createNotificationsInTransaction(rows, testTransaction(tx)),
    );

  test("the write hands back the ids it filed, and after commit each is queued for the recipient's devices", async () => {
    const pings = await fileAsRecipient([
      mention("test:push-a"),
      mention("test:push-b"),
    ]);
    const filed = pings.flatMap(
      ({ pushNotificationIds }) => pushNotificationIds,
    );
    seeded.push(...filed);

    expect(pings).toEqual([
      {
        userId: ids.userA1,
        organizationId: ids.orgA,
        inbox: true,
        pushNotificationIds: filed,
        // Mentions this person filed for themselves: by default, by email too.
        emailNotificationIds: filed,
      },
    ]);
    const stored = await testDb
      .select({ id: notifications.id })
      .from(notifications)
      .where(inArray(notifications.id, filed));
    expect(stored).toHaveLength(2);

    const queued: string[][] = [];
    pingNotificationRecipients(
      pings,
      (notificationIds) => {
        queued.push([...notificationIds]);
      },
      () => undefined,
    );
    expect(queued).toEqual([filed]);
  });

  test("by default, a kind that asks nothing of the person reaches the inbox only", async () => {
    const pings = await fileAsRecipient([exportReady("test:push-export")]);
    const written = await testDb
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.idempotencyKey, "test:push-export"));
    seeded.push(...written.map(({ id }) => id));

    expect(written).toHaveLength(1);
    expect(pings).toEqual([
      {
        userId: ids.userA1,
        organizationId: ids.orgA,
        inbox: true,
        pushNotificationIds: [],
        emailNotificationIds: [],
      },
    ]);
  });

  test("a replayed write files nothing new, so nothing is queued twice", async () => {
    const first = await fileAsRecipient([mention("test:push-replay")]);
    seeded.push(
      ...first.flatMap(({ pushNotificationIds }) => pushNotificationIds),
    );

    const replay = await fileAsRecipient([mention("test:push-replay")]);
    expect(replay).toEqual([]);

    const queued: string[][] = [];
    pingNotificationRecipients(
      replay,
      (notificationIds) => {
        queued.push([...notificationIds]);
      },
      () => undefined,
    );
    expect(queued).toEqual([[]]);
  });

  test("filing does not depend on push: unconfigured, the write and its ping still go through", async () => {
    const row = mention("test:push-unconfigured");
    await fanOutNotifications([row], fanOutDb());
    const stored = await testDb
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.idempotencyKey, row.idempotencyKey));
    seeded.push(...stored.map(({ id }) => id));
    expect(stored).toHaveLength(1);
  });
});

const READ_AT = new Date("2026-08-05T09:00:00.000Z");

describe("one row per item", () => {
  const actor = () => ({ userId: ids.userA1, organizationId: ids.orgA });
  const tasks: SafeId<"entity">[] = [];

  afterEach(async () => {
    await testDb.delete(entities).where(inArray(entities.id, tasks.splice(0)));
  });

  // Only what each test files.
  beforeEach(async () => {
    await testDb
      .delete(notifications)
      .where(inArray(notifications.id, seeded.splice(0)));
  });

  const newTask = async (name: string) => {
    const id = createSafeId<"entity">();
    await testDb
      .insert(entities)
      .values({ id, workspaceId: ids.wsA1, kind: "task", name });
    tasks.push(id);
    return id;
  };

  const newComment = async (entityId: SafeId<"entity">) => {
    const id = createSafeId<"comment">();
    await testDb.insert(comments).values({
      id,
      workspaceId: ids.wsA1,
      entityId,
      body: "Please check",
      authorId: ids.userAdmin,
    });
    return id;
  };

  type ItemEvent = {
    /** Microseconds after a fixed start, finer than a JavaScript date. */
    at: number;
    actorName?: string;
    commentId?: SafeId<"comment">;
    documentComment?: DocumentCommentRef;
    inInbox?: boolean;
    kind?:
      "chat_comment" | "chat_shared" | "comment" | "mention" | "task_assigned";
    readAt?: Date;
  };

  const fileEvent = async (
    pointer: NotificationPointer,
    {
      actorName = "Ada",
      at,
      commentId,
      documentComment,
      inInbox = true,
      kind = NOTIFICATION_KIND.COMMENT,
      readAt,
    }: ItemEvent,
  ) => {
    const id = createSafeId<"notification">();
    await testDb.insert(notifications).values({
      id,
      userId: ids.userA1,
      organizationId: ids.orgA,
      kind,
      metadata: { actorName },
      ...pointer,
      commentId: commentId ?? null,
      documentComment: documentComment ?? null,
      idempotencyKey: `test:item:${id}`,
      inInbox,
      readAt: readAt ?? null,
      createdAt: sql`timestamptz '2026-12-01 09:00:00Z' + ${at} * interval '1 microsecond'`,
    });
    seeded.push(id);
    return id;
  };

  const fileTaskEvent = async (taskId: string, event: ItemEvent) =>
    await fileEvent(
      {
        entityId: taskId,
        entityType: NOTIFICATION_ENTITY_TYPE.TASK,
        workspaceId: ids.wsA1,
      },
      event,
    );

  const markRead = async (notificationId: SafeId<"notification">) =>
    await markNotificationRead.handler(
      asTestRaw<ReadContext>({
        ...contextFor(actor()),
        params: { notificationId },
      }),
    );

  const unreadIds = async () => {
    const rows = await testDb
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(inArray(notifications.id, seeded), isNull(notifications.readAt)),
      );
    return new Set(rows.map(({ id }) => id));
  };

  test("everything about a task is one row: its name, its newest news, how much is new and where it opens", async () => {
    const taskId = await newTask("Draft the lease");
    const older = await newComment(taskId);
    const newest = await newComment(taskId);
    await fileTaskEvent(taskId, {
      at: 1,
      kind: "task_assigned",
      readAt: READ_AT,
    });
    await fileTaskEvent(taskId, { at: 2, commentId: older });
    const last = await fileTaskEvent(taskId, {
      actorName: "Clara Novak",
      at: 3,
      commentId: newest,
    });
    const other = await newTask("Send the notice");
    await fileTaskEvent(other, { at: 4, kind: "task_assigned" });

    const page = await listAs(actor());
    expect(page.items).toMatchObject([
      { entityId: other, unreadEventCount: 1, commentId: null },
      {
        id: last,
        kind: "comment",
        metadata: { actorName: "Clara Novak" },
        entityId: taskId,
        commentId: newest,
        readAt: null,
        item: { status: "available", name: "Draft the lease" },
        unreadEventCount: 2,
      },
    ]);
    // Two items, not three events.
    expect(page.unreadCount).toBe(2);
  });

  test("an unread mention speaks for its item, and gives way once it is read", async () => {
    const taskId = await newTask("Draft the lease");
    const naming = await newComment(taskId);
    const mention = await fileTaskEvent(taskId, {
      actorName: "Tom Novak",
      at: 1,
      commentId: naming,
      kind: "mention",
    });
    const comment = await newComment(taskId);
    const last = await fileTaskEvent(taskId, { at: 2, commentId: comment });
    const line = async () => (await listAs(actor())).items;

    expect(await line()).toMatchObject([
      {
        id: last,
        kind: "mention",
        metadata: { actorName: "Tom Novak" },
        // It opens at what it says, not at the comment that came after.
        commentId: naming,
        unreadEventCount: 2,
      },
    ]);
    await markRead(mention);
    expect(await line()).toMatchObject([
      { id: last, commentId: comment, kind: "comment", unreadEventCount: 1 },
    ]);
  });

  test("a mention about no comment opens the item, not somebody else's comment", async () => {
    const taskId = await newTask("Draft the lease");
    await fileTaskEvent(taskId, {
      actorName: "Tom Novak",
      at: 1,
      kind: "mention",
    });
    await fileTaskEvent(taskId, { at: 2, commentId: await newComment(taskId) });
    expect((await listAs(actor())).items).toMatchObject([
      {
        kind: "mention",
        metadata: { actorName: "Tom Novak" },
        commentId: null,
        unreadEventCount: 2,
      },
    ]);
  });

  test("a deleted comment takes its news out of the row, and the last one takes the row", async () => {
    const taskId = await newTask("Draft the lease");
    const older = await newComment(taskId);
    const naming = await newComment(taskId);
    const first = await fileTaskEvent(taskId, {
      actorName: "Clara Novak",
      at: 1,
      commentId: older,
    });
    await fileTaskEvent(taskId, {
      actorName: "Tom Novak",
      at: 2,
      commentId: naming,
      kind: "mention",
    });
    expect((await listAs(actor())).items).toMatchObject([
      { commentId: naming, kind: "mention", unreadEventCount: 2 },
    ]);

    await testDb.delete(comments).where(eq(comments.id, naming));
    const left = await listAs(actor());
    expect(left.items).toMatchObject([
      {
        id: first,
        commentId: older,
        kind: "comment",
        metadata: { actorName: "Clara Novak" },
        unreadEventCount: 1,
      },
    ]);
    expect(left.unreadCount).toBe(1);

    await testDb.delete(comments).where(eq(comments.id, older));
    expect(await listAs(actor())).toMatchObject({ items: [], unreadCount: 0 });
  });

  const newDocument = async (name: string) => {
    const id = createSafeId<"entity">();
    await testDb
      .insert(entities)
      .values({ id, workspaceId: ids.wsA1, kind: "document", name });
    tasks.push(id);
    return {
      entityId: id,
      entityType: NOTIFICATION_ENTITY_TYPE.DOCUMENT,
      workspaceId: ids.wsA1,
    };
  };

  /** A comment in a document's file, told apart by its paragraph and date. */
  const inFile = (paraId: string): DocumentCommentRef => ({
    date: "2026-12-01T09:00:00Z",
    paraId,
    propertyId: "property-1",
  });

  test("a document says and opens at its unread mention, then at its newest comment", async () => {
    const document = await newDocument("Share purchase agreement");
    const mention = await fileEvent(document, {
      actorName: "Tom Novak",
      at: 1,
      documentComment: inFile("5A3B1C2D"),
      kind: "mention",
    });
    const last = await fileEvent(document, {
      at: 2,
      documentComment: inFile("5A3B1C2E"),
    });
    const line = async () => (await listAs(actor())).items;
    const shown = {
      commentId: null,
      id: last,
      item: { status: "available", name: "Share purchase agreement" },
      // Only a task can be silenced.
      muteState: null,
    };
    const newest = { ...shown, documentComment: inFile("5A3B1C2E") };

    expect(await line()).toMatchObject([
      {
        ...shown,
        documentComment: inFile("5A3B1C2D"),
        kind: "mention",
        metadata: { actorName: "Tom Novak" },
        unreadEventCount: 2,
      },
    ]);
    await markRead(mention);
    expect(await line()).toMatchObject([
      { ...newest, kind: "comment", unreadEventCount: 1 },
    ]);
    // Read, it still opens where its newest news is.
    await markRead(last);
    expect(await line()).toMatchObject([{ ...newest, unreadEventCount: 0 }]);
  });

  test("a chat says and opens at its unread mention, then at its newest event, and a deleted chat leaves nothing", async () => {
    const threadId = createSafeId<"chatThread">();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "Limitation periods",
    });
    const chat = {
      entityId: threadId,
      entityType: NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
      workspaceId: null,
    };
    const newChatComment = async () => {
      const id = createSafeId<"comment">();
      await testDb.insert(comments).values({
        id,
        threadId,
        messageId: createSafeId<"chatMessage">(),
        body: "Please check",
        authorId: ids.userAdmin,
      });
      return id;
    };
    const mentioned = await newChatComment();
    const newest = await newChatComment();
    const mention = await fileEvent(chat, {
      actorName: "Tom Novak",
      at: 1,
      commentId: mentioned,
      kind: "mention",
    });
    await fileEvent(chat, { at: 2, kind: "chat_shared" });
    const last = await fileEvent(chat, {
      at: 3,
      commentId: newest,
      kind: "chat_comment",
    });
    const line = async () => (await listAs(actor())).items;
    const shown = {
      documentComment: null,
      id: last,
      item: { status: "available", name: "Limitation periods" },
      // Only a task can be silenced.
      muteState: null,
    };

    expect(await line()).toMatchObject([
      {
        ...shown,
        commentId: mentioned,
        kind: "mention",
        metadata: { actorName: "Tom Novak" },
        unreadEventCount: 3,
      },
    ]);
    await markRead(mention);
    expect(await line()).toMatchObject([
      {
        ...shown,
        commentId: newest,
        kind: "chat_comment",
        unreadEventCount: 2,
      },
    ]);
    // About no comment, so it opens the chat.
    await fileEvent(chat, { at: 4, kind: "chat_shared" });
    expect(await line()).toMatchObject([
      { commentId: null, kind: "chat_shared", unreadEventCount: 3 },
    ]);
    await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
    expect(await listAs(actor())).toMatchObject({ items: [], unreadCount: 0 });
  });

  test("reading an item reads what was on screen: not what came after, not another item, not an alert still waiting", async () => {
    const taskId = await newTask("Draft the lease");
    const other = await newTask("Send the notice");
    await fileTaskEvent(taskId, { at: 1 });
    const alertOnly = await fileTaskEvent(taskId, { at: 2, inInbox: false });
    // Two events a microsecond apart are still told apart.
    const shown = await fileTaskEvent(taskId, { at: 3 });
    const later = await fileTaskEvent(taskId, { at: 4 });
    const neighbour = await fileTaskEvent(other, { at: 1 });

    expect(await markRead(shown)).toEqual({ unreadCount: 2 });
    expect(await unreadIds()).toEqual(new Set([alertOnly, later, neighbour]));
    expect(await markRead(shown)).toEqual({ unreadCount: 2 });
    expect(await unreadIds()).toEqual(new Set([alertOnly, later, neighbour]));
  });

  test("what cannot be opened any more names nobody and nothing, and is one unread thing until it is read", async () => {
    const taskId = await newTask("Draft the lease");
    const comment = await newComment(await newTask("Send the notice"));
    await fileTaskEvent(taskId, {
      actorName: "Tom Novak",
      at: 1,
      kind: "mention",
    });
    const last = await fileTaskEvent(taskId, {
      actorName: "Clara Novak",
      at: 2,
      commentId: comment,
    });
    // Its matter is still open to the reader, and the item is gone.
    const exportId = createSafeId<"reportExport">();
    const exported = createSafeId<"notification">();
    await testDb.insert(notifications).values({
      id: exported,
      userId: ids.userA1,
      organizationId: ids.orgA,
      kind: NOTIFICATION_KIND.REPORT_EXPORT_FAILED,
      metadata: { title: "Merger checklist" },
      entityType: NOTIFICATION_ENTITY_TYPE.REPORT_EXPORT,
      entityId: exportId,
      workspaceId: ids.wsA1,
      idempotencyKey: `test:item:${exported}`,
      createdAt: new Date("2026-11-01T09:00:00.000Z"),
    });
    seeded.push(exported);
    const document = await newDocument("Disclosure letter");
    const inDocument = await fileEvent(document, {
      actorName: "Eva Novak",
      at: 1,
      documentComment: inFile("5A3B1C2D"),
      kind: "mention",
    });
    await testDb
      .delete(entities)
      .where(inArray(entities.id, [taskId, document.entityId]));

    const page = await listAs(actor());
    const gone = {
      commentId: null,
      documentComment: null,
      item: { status: "unavailable" },
      metadata: {},
      readAt: null,
      unreadEventCount: 1,
    };
    expect(page.items).toMatchObject([
      { ...gone, entityId: taskId, id: last, kind: "comment" },
      {
        ...gone,
        entityId: document.entityId,
        id: inDocument,
        kind: "mention",
      },
      {
        ...gone,
        entityId: exportId,
        id: exported,
        kind: "report_export_failed",
      },
    ]);
    expect(page.items.map(({ metadata }) => metadata)).toEqual([{}, {}, {}]);
    expect(JSON.stringify(page)).not.toMatch(
      /Novak|Merger|Draft|Disclosure|5A3B1C2D/u,
    );

    expect(await markRead(last)).toEqual({ unreadCount: 2 });
    expect((await listAs(actor())).items).toMatchObject([
      { id: last, metadata: {}, unreadEventCount: 0 },
      { id: inDocument, metadata: {}, unreadEventCount: 1 },
      { id: exported, unreadEventCount: 1 },
    ]);
  });

  test("paging lists every item once, by its newest news, however its events are spread", async () => {
    await assertProperty(
      "paging lists every item once, by its newest news, however its events are spread",
      fc.asyncProperty(
        fc.array(
          fc.record({
            // Few items and few moments, so events share both.
            at: fc.integer({ min: 0, max: 5 }),
            item: fc.integer({ min: 0, max: 4 }),
            read: fc.boolean(),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        fc.integer({ min: 1, max: 3 }),
        async (events, limit) => {
          const items = await Promise.all(
            Array.from({ length: 5 }, async () => await newTask("A task")),
          );
          const filed: {
            at: number;
            id: string;
            item: string;
            read: boolean;
          }[] = [];
          for (const { at, item, read } of events) {
            const entityId = items[item] ?? panic("The item exists");
            const id = await fileTaskEvent(entityId, {
              at,
              ...(read ? { readAt: READ_AT } : {}),
            });
            filed.push({ at, id, item: entityId, read });
          }
          const newestFirst = filed.toSorted(
            (a, b) => b.at - a.at || (a.id < b.id ? 1 : -1),
          );
          const expected = [
            ...new Set(newestFirst.map(({ item }) => item)),
          ].map((item) => ({
            entityId: item,
            id: newestFirst.find((event) => event.item === item)?.id,
            unreadEventCount: filed.filter(
              (event) => event.item === item && !event.read,
            ).length,
          }));

          const listed: typeof expected = [];
          let cursor: string | null = null;
          do {
            const page: Awaited<ReturnType<typeof listAs>> = await listAs(
              actor(),
              cursor === null ? { limit } : { cursor, limit },
            );
            for (const { entityId, id, unreadEventCount } of page.items) {
              listed.push({ entityId: entityId ?? "", id, unreadEventCount });
            }
            expect(page.unreadCount).toBe(
              expected.filter(({ unreadEventCount }) => unreadEventCount > 0)
                .length,
            );
            cursor = page.nextCursor;
          } while (cursor !== null);

          await testDb
            .delete(notifications)
            .where(inArray(notifications.id, seeded.splice(0)));
          expect(listed).toEqual(expected);
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe("a muted task", () => {
  const actor = () => ({ userId: ids.userA1, organizationId: ids.orgA });
  const tasks: SafeId<"entity">[] = [];

  afterEach(async () => {
    await testDb.delete(entities).where(inArray(entities.id, tasks.splice(0)));
  });

  const newTask = async (name: string) => {
    const id = createSafeId<"entity">();
    await testDb
      .insert(entities)
      .values({ id, workspaceId: ids.wsA1, kind: "task", name });
    tasks.push(id);
    return id;
  };

  const mute = async (taskId: SafeId<"entity">, userId: SafeId<"user">) => {
    await testDb.insert(notificationMutes).values({
      id: createSafeId<"notificationMute">(),
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      taskId,
      userId,
    });
  };

  const assigned = (
    taskId: SafeId<"entity">,
    userId: SafeId<"user">,
  ): NewNotification => ({
    kind: NOTIFICATION_KIND.TASK_ASSIGNED,
    metadata: { actorName: "Ada" },
    entityType: NOTIFICATION_ENTITY_TYPE.TASK,
    entityId: taskId,
    workspaceId: ids.wsA1,
    organizationId: ids.orgA,
    userId,
    idempotencyKey: `test:mute:assigned:${taskId}`,
  });

  const mentioned = (
    taskId: SafeId<"entity">,
    userId: SafeId<"user">,
  ): NewNotification => ({
    kind: NOTIFICATION_KIND.MENTION,
    metadata: { actorName: "Ada" },
    entityType: NOTIFICATION_ENTITY_TYPE.TASK,
    entityId: taskId,
    workspaceId: ids.wsA1,
    commentId: null,
    organizationId: ids.orgA,
    userId,
    idempotencyKey: `test:mute:mentioned:${taskId}`,
  });

  /** Files `rows` and answers who was told of what, on any channel. */
  const file = async (rows: readonly NewNotification[]) => {
    const told: string[] = [];
    await fanOutNotifications(rows, fanOutDb(), (pings) => {
      told.push(...pings.map(({ userId }) => userId));
    });
    const stored = await testDb
      .select({
        id: notifications.id,
        kind: notifications.kind,
        taskId: sql<string>`${notifications.entityId}`,
        userId: notifications.userId,
      })
      .from(notifications)
      .where(inArray(notifications.entityId, [...tasks]));
    seeded.push(...stored.map(({ id }) => id));
    return {
      told: new Set(told),
      stored: new Set(
        stored.map(({ kind, taskId, userId }) => `${userId} ${kind} ${taskId}`),
      ),
    };
  };

  test("tells its person nothing but a mention of them, and leaves other tasks and other people alone", async () => {
    const silenced = await newTask("Silenced");
    const other = await newTask("Other");
    await mute(silenced, ids.userA1);

    expect(
      await file([
        assigned(silenced, ids.userA1),
        // In one batch with news that stays silent.
        mentioned(silenced, ids.userA1),
        assigned(silenced, ids.userAdmin),
        assigned(other, ids.userA1),
      ]),
    ).toEqual({
      told: new Set([ids.userA1, ids.userAdmin]),
      stored: new Set([
        `${ids.userA1} mention ${silenced}`,
        `${ids.userAdmin} task_assigned ${silenced}`,
        `${ids.userA1} task_assigned ${other}`,
      ]),
    });
  });

  test("silenced alone, it wakes no device and no inbox", async () => {
    const silenced = await newTask("Silenced");
    await mute(silenced, ids.userA1);
    expect(await file([assigned(silenced, ids.userA1)])).toEqual({
      told: new Set(),
      stored: new Set(),
    });
  });

  test("silenced after its push was queued, the push is not sent; a mention's is", async () => {
    const taskId = await newTask("Silenced later");
    await file([assigned(taskId, ids.userA1), mentioned(taskId, ids.userA1)]);
    const rows = await testDb
      .select({ id: notifications.id, kind: notifications.kind })
      .from(notifications)
      .where(eq(notifications.entityId, taskId));
    const { readRecipient } = createPushDeliveryDeps(
      asTestRaw<Parameters<typeof createPushDeliveryDeps>[0]>(testDb),
      { send: async () => await Promise.resolve({ type: "delivered" }) },
    );
    const reaching = async () =>
      new Map(
        await Promise.all(
          rows.map(
            async ({ id, kind }) =>
              [kind, (await readRecipient(id))?.pushEnabled] as const,
          ),
        ),
      );

    expect(await reaching()).toEqual(
      new Map([
        ["task_assigned", true],
        ["mention", true],
      ]),
    );
    await mute(taskId, ids.userA1);
    expect(await reaching()).toEqual(
      new Map([
        ["task_assigned", false],
        ["mention", true],
      ]),
    );
  });

  test("its row says that it is muted, another person's mute shows on nobody else's, and what cannot be muted says neither", async () => {
    const mine = await newTask("Mine");
    const theirs = await newTask("Theirs");
    await file([assigned(mine, ids.userA1), assigned(theirs, ids.userA1)]);
    await mute(mine, ids.userA1);
    await mute(theirs, ids.userAdmin);

    const page = await listAs(actor());
    const stateOf = new Map(
      page.items.map(({ entityId, id, muteState }) => [
        entityId ?? id,
        muteState,
      ]),
    );
    expect(stateOf.get(mine)).toBe("muted");
    expect(stateOf.get(theirs)).toBe("unmuted");
    expect(stateOf.get(readA1)).toBeNull();

    await testDb.delete(entities).where(eq(entities.id, mine));
    const afterwards = await listAs(actor());
    expect(
      afterwards.items.find(({ entityId }) => entityId === mine),
    ).toMatchObject({ item: { status: "unavailable" }, muteState: null });
  });

  test("a deleted task takes its mutes along", async () => {
    const taskId = await newTask("Short-lived");
    await mute(taskId, ids.userA1);
    await testDb.delete(entities).where(eq(entities.id, taskId));
    expect(
      await testDb.$count(
        notificationMutes,
        eq(notificationMutes.taskId, taskId),
      ),
    ).toBe(0);
  });
});
