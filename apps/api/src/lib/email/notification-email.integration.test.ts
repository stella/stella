import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { createHmac } from "node:crypto";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { NOTIFICATION_CHANNEL } from "@stll/api-contract/notification-preferences";
import type { NotificationChannel } from "@stll/api-contract/notification-preferences";
import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
  NOTIFICATION_KINDS,
  RETIRED_NOTIFICATION_KINDS,
} from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";
import { Temporal } from "@stll/time";
import { NOTIFICATION_DETAIL_FIELD } from "@stll/transactional/push/notification-details";

import { user } from "@/api/db/auth-schema";
import {
  comments,
  entities,
  entityVersions,
  fields,
  notificationMutes,
  notifications,
  organizationSettings,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { createUnsubscribeFromEmail } from "@/api/handlers/email-unsubscribe/unsubscribe";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import { AwsRequestError } from "@/api/lib/aws/sigv4";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  readNotificationEmailAccount,
  writeNotificationOverrides,
} from "@/api/lib/db/account-row";
import type { NotificationEmailJobData } from "@/api/lib/email/notification-email-queue";
import {
  createNotificationEmailDeps,
  deliverNotificationEmail,
  runNotificationEmailJob,
} from "@/api/lib/email/notification-email-worker";
import type { NotificationEmail } from "@/api/lib/email/notification-email-worker";
import type { EmailSendOutcome } from "@/api/lib/email/transport";
import {
  createEmailUnsubscribeToken,
  EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS,
} from "@/api/lib/email/unsubscribe-token";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import {
  NOTIFICATION_DETAIL_MAX_LENGTH,
  readNotificationDetails,
} from "@/api/lib/notifications/notification-details";
import { readUnreadCountInTx } from "@/api/lib/notifications/notification-items";
import {
  resolveNotificationPreferences,
  withNotificationChannel,
} from "@/api/lib/notifications/notification-preferences";
import type { NotificationOverrides } from "@/api/lib/notifications/notification-preferences";
import {
  createNotificationsInTransaction,
  pingNotificationRecipients,
} from "@/api/lib/notifications/notifications";
import type { NotificationPing } from "@/api/lib/notifications/notifications";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  lockAssignablePeople,
  writeTaskAssignments,
} from "@/api/lib/tasks/assignment-membership";
import {
  oweTaskAssigned,
  taskAssignedNotifications,
} from "@/api/lib/tasks/assignment-notifications";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestServer } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  applicationRoleDatabase,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type WorkerDatabase = Parameters<typeof createNotificationEmailDeps>[0];
type ReadingDatabase = Parameters<typeof readNotificationEmailAccount>[0];
type OwnerDatabase = Parameters<typeof writeNotificationOverrides>[0];

const API_BASE = "https://api.example.test";
const FRONTEND = "https://app.example.test";
// The keys and clock the mounted route checks a link against.
const key = deriveSigningKey("emailUnsubscribe");
const now = Temporal.Now.instant().epochMilliseconds;

const testState = createTestState({ file: import.meta.path, config: env });

let testDb: TestDatabase;
let ids: TestIds;
let server: TestServer;
const tasks: SafeId<"entity">[] = [];
const documents: SafeId<"entity">[] = [];
const fileProperties: SafeId<"property">[] = [];
const filed: SafeId<"notification">[] = [];
const sent: NotificationEmail[] = [];

/** The preferences owner, on the test connection. */
const changeOverrides = async (
  userId: SafeId<"user">,
  change: (current: NotificationOverrides) => NotificationOverrides,
) =>
  await writeNotificationOverrides(
    asTestRaw<OwnerDatabase>(testDb),
    userId,
    change,
  );

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  server = serveForTest(
    createHttpApp({
      routes: routes(
        {
          "/email-unsubscribe/:token": {
            POST: createUnsubscribeFromEmail({ changeOverrides }),
          },
        },
        { prefix: "/public" },
      ),
      middleware: [errorBoundary],
    }),
  );
  ids = fixture.ids;
  await setEmailVerified(true);
});

/** Whether the recipient proved their address; the fixture's are unproven. */
const setEmailVerified = async (verified: boolean) => {
  await testDb
    .update(user)
    .set({ emailVerified: verified })
    .where(eq(user.id, ids.userA2));
};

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

const resetPreferences = async () => {
  await testDb
    .update(user)
    .set({ notificationOverrides: null })
    .where(inArray(user.id, [ids.userA1, ids.userA2]));
};

afterAll(async () => {
  if (filed.length > 0) {
    await testDb.delete(notifications).where(inArray(notifications.id, filed));
  }
  if (tasks.length > 0) {
    await testDb.delete(entities).where(inArray(entities.id, tasks));
  }
  for (const entityId of documents) {
    await deleteDocument(entityId);
  }
  if (fileProperties.length > 0) {
    await testDb
      .delete(properties)
      .where(inArray(properties.id, fileProperties));
  }
  await resetPreferences();
  await setDetailsHidden(false);
  await setEmailVerified(false);
  await server.stop();
  await releaseRlsFixture();
});

const ACCEPTED: EmailSendOutcome = { type: "accepted_untracked" };

/** The send of one test's mail service, in place of an accepted message. */
type Send = () => Promise<EmailSendOutcome>;

const delivery = (send: Send = async () => await Promise.resolve(ACCEPTED)) =>
  createNotificationEmailDeps(asTestRaw<WorkerDatabase>(testDb), {
    // The application role, so the recipient's row security decides what
    // the email may name.
    rlsDatabase: applicationRoleDatabase(testDb),
    apiBaseUrl: API_BASE,
    frontendUrl: FRONTEND,
    key,
    now: () => now,
    sendEmail: async (email) => {
      sent.push(email);
      return await send();
    },
  });

const TASK_NAME = "Draft the reply";

/** A new task in the second matter, where both members work. */
const newTask = async (name = TASK_NAME) => {
  const id = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id,
    workspaceId: ids.wsA2,
    kind: "task",
    name,
  });
  tasks.push(id);
  return id;
};

const fileContent = (fileName: string) => ({
  version: 1 as const,
  type: "file" as const,
  id: Bun.randomUUIDv7(),
  fileName,
  mimeType: DOCX_MIME_TYPE,
  sizeBytes: 1024,
  encrypted: false,
  sha256Hex: "a".repeat(64),
  pdfFileId: null,
});

/**
 * A document in the second matter with a replaced first version and, on its
 * current one, a primary file and a later attachment.
 */
const newDocument = async () => {
  const entityId = createSafeId<"entity">();
  const replacedVersionId = createSafeId<"entityVersion">();
  const currentVersionId = createSafeId<"entityVersion">();
  const filePropertyId = createSafeId<"property">();
  const attachmentPropertyId = createSafeId<"property">();
  const replacedFieldId = createSafeId<"field">();
  const primaryFieldId = createSafeId<"field">();
  const attachmentFieldId = createSafeId<"field">();
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA2,
    kind: "document",
    name: "Share purchase agreement",
  });
  documents.push(entityId);
  await testDb.insert(entityVersions).values([
    {
      id: replacedVersionId,
      workspaceId: ids.wsA2,
      entityId,
      versionNumber: 1,
    },
    { id: currentVersionId, workspaceId: ids.wsA2, entityId, versionNumber: 2 },
  ]);
  await testDb
    .update(entities)
    .set({ currentVersionId })
    .where(eq(entities.id, entityId));
  await testDb.insert(properties).values(
    [
      { id: filePropertyId, name: "Agreement" },
      { id: attachmentPropertyId, name: "Disclosure letter" },
    ].map((property) => ({
      ...property,
      workspaceId: ids.wsA2,
      content: { version: 1 as const, type: "file" as const },
      tool: { version: 1 as const, type: "manual-input" as const },
      status: "fresh" as const,
    })),
  );
  fileProperties.push(filePropertyId, attachmentPropertyId);
  // The attachment is stored first, so storage order cannot pass for the
  // creation order the primary file is chosen by.
  await testDb.insert(fields).values([
    {
      id: attachmentFieldId,
      workspaceId: ids.wsA2,
      propertyId: attachmentPropertyId,
      entityVersionId: currentVersionId,
      content: fileContent("disclosure-letter.docx"),
    },
    {
      id: primaryFieldId,
      workspaceId: ids.wsA2,
      propertyId: filePropertyId,
      entityVersionId: currentVersionId,
      content: fileContent("share-purchase-agreement.docx"),
    },
    {
      id: replacedFieldId,
      workspaceId: ids.wsA2,
      propertyId: filePropertyId,
      entityVersionId: replacedVersionId,
      content: fileContent("share-purchase-agreement.docx"),
    },
  ]);
  return {
    attachment: {
      fieldId: attachmentFieldId,
      propertyId: attachmentPropertyId,
    },
    currentVersionId,
    entityId,
    filePropertyId,
    primaryFieldId,
  };
};

const deleteDocument = async (entityId: SafeId<"entity">) => {
  await testDb
    .update(entities)
    .set({ currentVersionId: null })
    .where(eq(entities.id, entityId));
  await testDb.delete(entities).where(eq(entities.id, entityId));
};

const COMMENT_PARA_ID = "5A3B1C2D";

type MentionedDocument = {
  entityId: SafeId<"entity">;
  /** The file the comment is in. */
  filePropertyId: SafeId<"property">;
};

/**
 * userA1 mentions userA2 in a comment on a document; the notifications owed
 * an email.
 */
const mentionOnDocument = async ({
  entityId,
  filePropertyId,
}: MentionedDocument) => {
  const pings = await testDb.transaction(
    async (raw) =>
      await createNotificationsInTransaction(
        [
          {
            kind: NOTIFICATION_KIND.MENTION,
            metadata: { actorName: "Radek Hovorka" },
            userId: ids.userA2,
            organizationId: ids.orgA,
            idempotencyKey: `document-mention:${entityId}:${filePropertyId}`,
            entityType: NOTIFICATION_ENTITY_TYPE.DOCUMENT,
            entityId,
            documentComment: {
              date: null,
              paraId: COMMENT_PARA_ID,
              propertyId: filePropertyId,
            },
            workspaceId: ids.wsA2,
          },
        ],
        testTransaction(raw),
      ),
  );
  const email = pings.flatMap(
    ({ emailNotificationIds }) => emailNotificationIds,
  );
  filed.push(...email);
  expect(email).toHaveLength(1);
  return email;
};

/** What one filing routed where, once its transaction committed. */
type Routed = {
  pings: NotificationPing[];
  inbox: SafeId<"notification">[];
  push: SafeId<"notification">[];
  email: SafeId<"notification">[];
};

/**
 * One assignment as the task handlers write it, filed in the same
 * transaction, then routed as the committed write routes it.
 */
const assign = async ({
  actor,
  assignee,
  taskName,
}: {
  actor: SafeId<"user">;
  assignee: SafeId<"user">;
  taskName?: string;
}): Promise<Routed> => {
  const entityId = await newTask(taskName);
  const pings = await testDb.transaction(async (raw) => {
    const tx = testTransaction(raw);
    const written = await writeTaskAssignments({
      tx,
      assignable: await lockAssignablePeople({
        tx,
        workspaceId: ids.wsA2,
        userIds: [assignee],
      }),
      assignments: [
        { entityId, userId: assignee, role: TASK_ASSIGNEE_ROLE.ASSIGNEE },
      ],
    });
    const owed = await oweTaskAssigned(tx, {
      actorUserId: actor,
      workspaceId: ids.wsA2,
      written,
    });
    return await createNotificationsInTransaction(
      owed === null ? [] : await taskAssignedNotifications(tx, owed),
      tx,
    );
  });
  const push: SafeId<"notification">[] = [];
  const email: SafeId<"notification">[] = [];
  pingNotificationRecipients(
    pings,
    (pushIds) => {
      push.push(...pushIds);
    },
    (emailIds) => {
      email.push(...emailIds);
    },
  );
  const rows = await testDb
    .select({ id: notifications.id, inInbox: notifications.inInbox })
    .from(notifications)
    .where(eq(notifications.entityId, entityId));
  filed.push(...rows.map(({ id }) => id));
  return {
    pings,
    inbox: rows.filter(({ inInbox }) => inInbox).map(({ id }) => id),
    push,
    email,
  };
};

const deliver = async (
  notificationIds: readonly SafeId<"notification">[],
  send?: Send,
) =>
  await Promise.all(
    notificationIds.map(async (notificationId) =>
      (
        await deliverNotificationEmail({ notificationId }, delivery(send))
      ).unwrap(),
    ),
  );

const setChannel = async (
  userId: SafeId<"user">,
  kind: NotificationKind,
  channel: NotificationChannel,
  enabled: boolean,
) => {
  await changeOverrides(userId, (current) =>
    withNotificationChannel(current, kind, channel, enabled),
  );
};

const preferencesOf = async (userId: SafeId<"user">) =>
  resolveNotificationPreferences(
    (
      await readNotificationEmailAccount(
        asTestRaw<ReadingDatabase>(testDb),
        userId,
      )
    )?.notificationOverrides ?? {},
  );

const unreadInInbox = async (userId: SafeId<"user">) =>
  await testDb.transaction(
    async (raw) =>
      await readUnreadCountInTx(testTransaction(raw), {
        organizationId: ids.orgA,
        userId,
      }),
  );

/** The one-click token of a fresh email about a new assignment to userA2. */
const tokenFromNewEmail = async () => {
  sent.length = 0;
  await deliver(
    (await assign({ actor: ids.userA1, assignee: ids.userA2 })).email,
  );
  const email = sent.at(0) ?? panicNoEmail();
  const token = tokenOf(email);
  expect(email.unsubscribeUrl.endsWith(`#${token}`)).toBe(true);
  return token;
};

const postUnsubscribe = async (token: string, init: RequestInit) =>
  await server.fetch(
    `http://localhost/public/email-unsubscribe/${encodeURIComponent(token)}`,
    { method: "POST", ...init },
  );

const tokenOf = (email: NotificationEmail) =>
  email.oneClickUnsubscribeUrl.split("/").at(-1) ?? "";

describe("notification channels", () => {
  test("by default an assigned task reaches the inbox, the phone and the mailbox, and the email names the task, who assigned it and the matter", async () => {
    await resetPreferences();
    await setDetailsHidden(false);
    sent.length = 0;
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    expect(routed.inbox).toHaveLength(1);
    expect(routed.push).toEqual(routed.inbox);
    expect(routed.email).toEqual(routed.inbox);
    expect(routed.pings.map(({ inbox }) => inbox)).toEqual([true]);

    const results = await deliver(routed.email);
    expect(results.map(({ status }) => status)).toEqual(["sent"]);
    const [assignee] = await testDb
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, ids.userA2));
    const [actor] = await testDb
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, ids.userA1));
    const [matter] = await testDb
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, ids.wsA2));
    expect(sent).toEqual([
      {
        to: assignee?.email ?? "",
        lang: "en",
        kind: "task_assigned",
        appUrl: `${FRONTEND}/workspaces/${ids.wsA2}`,
        unsubscribeUrl: expect.stringMatching(
          /^https:\/\/app\.example\.test\/unsubscribe#eu1\./u,
        ),
        oneClickUnsubscribeUrl: expect.stringMatching(
          /^https:\/\/api\.example\.test\/public\/email-unsubscribe\/eu1\./u,
        ),
        details: [
          { field: "task", value: TASK_NAME },
          { field: "assignedBy", value: actor?.name ?? "" },
          { field: "matter", value: matter?.name ?? "" },
        ],
      },
    ]);
  });

  test("the organization keeping details out, even after the email was queued, sends one that names nothing", async () => {
    await resetPreferences();
    await setDetailsHidden(false);
    sent.length = 0;
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    await setDetailsHidden(true);
    try {
      expect((await deliver(routed.email)).map(({ status }) => status)).toEqual(
        ["sent"],
      );
      expect(sent.map(({ details }) => details)).toEqual([null]);
    } finally {
      await setDetailsHidden(false);
    }
  });

  test("a title with markup, line breaks and too much length arrives as one capped line of plain text", async () => {
    await resetPreferences();
    sent.length = 0;
    const hostile = `<img src=x onerror="alert(1)">\nDraft\r\n${"x".repeat(300)}`;
    await deliver(
      (
        await assign({
          actor: ids.userA1,
          assignee: ids.userA2,
          taskName: hostile,
        })
      ).email,
    );
    const task = sent
      .at(0)
      ?.details?.find(({ field }) => field === "task")?.value;
    expect(task?.startsWith('<img src=x onerror="alert(1)"> Draft x')).toBe(
      true,
    );
    expect(task).not.toMatch(/[\r\n]/u);
    expect(Array.from(task ?? "")).toHaveLength(NOTIFICATION_DETAIL_MAX_LENGTH);
    expect(task?.endsWith("…")).toBe(true);
  });

  test.each([
    NOTIFICATION_ENTITY_TYPE.DOCUMENT,
    NOTIFICATION_ENTITY_TYPE.ENTITY,
    NOTIFICATION_ENTITY_TYPE.TASK,
  ])("a mention names its %s target", async (entityType) => {
    await setDetailsHidden(false);
    const [pointed] = await testDb
      .select({ name: entities.name, matter: workspaces.name })
      .from(entities)
      .innerJoin(workspaces, eq(workspaces.id, entities.workspaceId))
      .where(eq(entities.id, ids.entityA1));
    const actorName = "Radek Hovorka";
    const details = await testDb.transaction(
      async (raw) =>
        await readNotificationDetails(testTransaction(raw), {
          organizationId: ids.orgA,
          kind: NOTIFICATION_KIND.MENTION,
          metadata: { actorName },
          workspaceId: ids.wsA1,
          entityType,
          entityId: ids.entityA1,
        }),
    );
    expect({ entityType, details }).toEqual({
      entityType,
      details: [
        { field: NOTIFICATION_DETAIL_FIELD.ITEM, value: pointed?.name ?? "" },
        { field: NOTIFICATION_DETAIL_FIELD.MENTIONED_BY, value: actorName },
        {
          field: NOTIFICATION_DETAIL_FIELD.MATTER,
          value: pointed?.matter ?? "",
        },
      ],
    });
  });

  test("a document mention opens the commented file of the current version at the comment", async () => {
    await resetPreferences();
    sent.length = 0;
    const document = await newDocument();
    const { attachment, entityId, primaryFieldId } = document;
    const results = [
      ...(await deliver(await mentionOnDocument(document))),
      ...(await deliver(
        await mentionOnDocument({
          entityId,
          filePropertyId: attachment.propertyId,
        }),
      )),
    ];
    expect(results.map(({ status }) => status)).toEqual(["sent", "sent"]);
    expect(sent.map(({ appUrl }) => appUrl)).toEqual(
      [primaryFieldId, attachment.fieldId].map(
        (fieldId) =>
          `${FRONTEND}/workspaces/${ids.wsA2}/all/document?entity=${entityId}&field=${fieldId}&comment=${COMMENT_PARA_ID}`,
      ),
    );
  });

  test("a mention on a document deleted or left without a file sends nothing", async () => {
    await resetPreferences();
    sent.length = 0;
    const deleted = await newDocument();
    const deletedEmail = await mentionOnDocument(deleted);
    await deleteDocument(deleted.entityId);
    const emptied = await newDocument();
    const emptiedEmail = await mentionOnDocument(emptied);
    await testDb
      .delete(fields)
      .where(eq(fields.entityVersionId, emptied.currentVersionId));

    expect(await deliver([...deletedEmail, ...emptiedEmail])).toEqual([
      { status: "skipped", reason: "not_unread" },
      { status: "skipped", reason: "not_unread" },
    ]);
    expect(sent).toEqual([]);
  });

  test("a mention on a document its recipient can no longer reach sends nothing", async () => {
    await resetPreferences();
    sent.length = 0;
    const email = await mentionOnDocument(await newDocument());
    await testDb
      .delete(workspaceMembers)
      .where(eq(workspaceMembers.id, ids.memberA2wsA2));
    try {
      expect(await deliver(email)).toEqual([
        { status: "skipped", reason: "not_unread" },
      ]);
      expect(sent).toEqual([]);
    } finally {
      await testDb.insert(workspaceMembers).values({
        id: ids.memberA2wsA2,
        workspaceId: ids.wsA2,
        userId: ids.userA2,
      });
    }
  });

  test("an address its owner never verified receives nothing", async () => {
    await resetPreferences();
    sent.length = 0;
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    await setEmailVerified(false);
    try {
      expect(await deliver(routed.email)).toEqual([
        { status: "skipped", reason: "unverified" },
      ]);
      expect(sent).toEqual([]);
    } finally {
      await setEmailVerified(true);
    }
  });

  test("assigning yourself files nothing", async () => {
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA1 });
    expect(routed).toMatchObject({ inbox: [], push: [], email: [] });
  });

  test("each channel turned off stops only that channel", async () => {
    await resetPreferences();
    await setChannel(
      ids.userA2,
      "task_assigned",
      NOTIFICATION_CHANNEL.PUSH,
      false,
    );
    const noPush = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    expect(noPush.inbox).toHaveLength(1);
    expect(noPush.push).toEqual([]);
    expect(noPush.email).toEqual(noPush.inbox);

    await resetPreferences();
    await setChannel(
      ids.userA2,
      "task_assigned",
      NOTIFICATION_CHANNEL.EMAIL,
      false,
    );
    const noEmail = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    expect(noEmail.push).toEqual(noEmail.inbox);
    expect(noEmail.email).toEqual([]);
    await resetPreferences();
  });

  test("with the app turned off, the row is filed for push and email but stays out of the inbox and its count", async () => {
    await resetPreferences();
    const before = await unreadInInbox(ids.userA2);
    await setChannel(
      ids.userA2,
      "task_assigned",
      NOTIFICATION_CHANNEL.IN_APP,
      false,
    );
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    expect(routed.inbox).toEqual([]);
    expect(routed.push).toHaveLength(1);
    expect(routed.email).toEqual(routed.push);
    expect(routed.pings.map(({ inbox }) => inbox)).toEqual([false]);
    expect(await unreadInInbox(ids.userA2)).toBe(before);
    await resetPreferences();
  });

  test("with every channel off, nothing is filed", async () => {
    await resetPreferences();
    for (const channel of Object.values(NOTIFICATION_CHANNEL)) {
      await setChannel(ids.userA2, "task_assigned", channel, false);
    }
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    expect(routed.pings).toEqual([]);
    expect(routed).toMatchObject({ inbox: [], push: [], email: [] });
    await resetPreferences();
  });

  test("email turned off after a job was queued sends nothing", async () => {
    await resetPreferences();
    sent.length = 0;
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    await setChannel(
      ids.userA2,
      "task_assigned",
      NOTIFICATION_CHANNEL.EMAIL,
      false,
    );
    expect(await deliver(routed.email)).toEqual([
      { status: "skipped", reason: "turned_off" },
    ]);
    expect(sent).toEqual([]);
    await resetPreferences();
  });

  test("an address the transport refuses is recorded as skipped", async () => {
    await resetPreferences();
    sent.length = 0;
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    expect(
      await deliver(
        routed.email,
        async () => await Promise.resolve({ type: "skipped" }),
      ),
    ).toEqual([{ status: "skipped", reason: "suppressed" }]);
    expect(sent).toHaveLength(1);
  });

  test("a notification read before its email goes out sends nothing", async () => {
    await resetPreferences();
    sent.length = 0;
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    const owed = [
      ...routed.email,
      ...(await mentionOnDocument(await newDocument())),
    ];
    await testDb
      .update(notifications)
      .set({ readAt: new Date(now) })
      .where(inArray(notifications.id, owed));
    expect(await deliver(owed)).toEqual([
      { status: "skipped", reason: "not_unread" },
      { status: "skipped", reason: "not_unread" },
    ]);
    expect(sent).toEqual([]);
  });
});

/** One task userA2 can open, with a comment by userA1 that mentions them. */
const mentionInComment = async () => await mentionOnItem(await newTask());

const mentionOnItem = async (taskId: SafeId<"entity">) => {
  const commentId = createSafeId<"comment">();
  await testDb.insert(comments).values({
    id: commentId,
    workspaceId: ids.wsA2,
    entityId: taskId,
    body: "Please check, @Bob",
    authorId: ids.userA1,
  });
  const pings = await testDb.transaction(
    async (raw) =>
      await createNotificationsInTransaction(
        [
          {
            kind: NOTIFICATION_KIND.MENTION,
            metadata: { actorName: "Radek Hovorka" },
            userId: ids.userA2,
            organizationId: ids.orgA,
            idempotencyKey: `mention:${commentId}`,
            entityType: NOTIFICATION_ENTITY_TYPE.TASK,
            entityId: taskId,
            workspaceId: ids.wsA2,
            commentId,
          },
        ],
        testTransaction(raw),
      ),
  );
  const email = pings.flatMap(
    ({ emailNotificationIds }) => emailNotificationIds,
  );
  filed.push(...email);
  expect(email).toHaveLength(1);
  return { commentId, email, taskId };
};

const claimedAtOf = async (notificationId: SafeId<"notification">) => {
  const [row] = await testDb
    .select({ claimedAt: notifications.emailClaimedAt })
    .from(notifications)
    .where(eq(notifications.id, notificationId));
  return row?.claimedAt;
};

describe("an email that waited", () => {
  test("a mention whose comment still stands is emailed, one deleted meanwhile is not", async () => {
    await resetPreferences();
    sent.length = 0;
    const standing = await mentionInComment();
    const deleted = await mentionInComment();
    await testDb.delete(comments).where(eq(comments.id, deleted.commentId));
    expect(await deliver([...standing.email, ...deleted.email])).toEqual([
      { status: "sent", outcome: ACCEPTED },
      { status: "skipped", reason: "not_found" },
    ]);
    expect(sent).toHaveLength(1);
  });

  test("a task silenced meanwhile sends nothing but a mention", async () => {
    await resetPreferences();
    sent.length = 0;
    const assigned = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    const mentioned = await mentionInComment();
    for (const taskId of tasks.slice(-2)) {
      await testDb.insert(notificationMutes).values({
        id: createSafeId<"notificationMute">(),
        organizationId: ids.orgA,
        workspaceId: ids.wsA2,
        taskId,
        userId: ids.userA2,
      });
    }
    expect(await deliver(assigned.email)).toEqual([
      { status: "skipped", reason: "not_unread" },
    ]);
    expect(await deliver(mentioned.email)).toEqual([
      { status: "sent", outcome: ACCEPTED },
    ]);
  });

  test("a mention on an item whose feature is off by then sends nothing", async () => {
    await resetPreferences();
    sent.length = 0;
    const setListsEnabled = (enabled: boolean) => {
      testState.setConfig("FEATURE_LEGAL_LISTS", true);
      testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
        [LEGAL_LISTS_FEATURE_ID]: enabled
          ? [{ type: "organization", organizationId: ids.orgA }]
          : [],
      });
    };
    const listItem = async () => {
      const itemId = await newTask();
      await testDb
        .update(entities)
        .set({ listItemType: "fact" })
        .where(eq(entities.id, itemId));
      return itemId;
    };
    const { email } = await mentionOnItem(await listItem());
    setListsEnabled(false);
    expect(await deliver(email)).toEqual([
      { status: "skipped", reason: "not_unread" },
    ]);
    setListsEnabled(true);
    expect(await deliver(email)).toEqual([
      { status: "sent", outcome: ACCEPTED },
    ]);
    expect(sent).toHaveLength(1);
  });

  test("a task deleted meanwhile sends nothing", async () => {
    await resetPreferences();
    sent.length = 0;
    const { email, taskId } = await mentionInComment();
    // The comment goes with its task; an assignment has none to go with.
    const assigned = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    await testDb.delete(entities).where(inArray(entities.id, tasks));
    expect(await deliver([...email, ...assigned.email])).toEqual([
      { status: "skipped", reason: "not_found" },
      { status: "skipped", reason: "not_unread" },
    ]);
    expect(tasks).toContain(taskId);
    expect(sent).toEqual([]);
  });

  test("a matter lost between the last look and the send sends nothing", async () => {
    await resetPreferences();
    sent.length = 0;
    const { email } = await mentionInComment();
    const deps = delivery();
    try {
      const results = await Promise.all(
        email.map(async (notificationId) =>
          (
            await deliverNotificationEmail(
              { notificationId },
              {
                ...deps,
                readAccount: async (userId) => {
                  await testDb
                    .delete(workspaceMembers)
                    .where(eq(workspaceMembers.id, ids.memberA2wsA2));
                  return await deps.readAccount(userId);
                },
              },
            )
          ).unwrap(),
        ),
      );
      expect(results).toEqual([{ status: "skipped", reason: "not_claimed" }]);
      expect(sent).toEqual([]);
    } finally {
      await testDb
        .insert(workspaceMembers)
        .values({
          id: ids.memberA2wsA2,
          workspaceId: ids.wsA2,
          userId: ids.userA2,
        })
        .onConflictDoNothing();
    }
  });

  test("two workers holding the same notification send one email", async () => {
    await resetPreferences();
    sent.length = 0;
    const { email } = await mentionInComment();
    // Both have read and decided before either may claim.
    const ready = Promise.withResolvers<undefined>();
    let waiting = 0;
    const racing = () => {
      const deps = delivery();
      return {
        ...deps,
        claim: async (...claim: Parameters<typeof deps.claim>) => {
          waiting += 1;
          if (waiting === 2) {
            ready.resolve(undefined);
          }
          await ready.promise;
          return await deps.claim(...claim);
        },
      };
    };
    const [notificationId = panicNoEmail()] = email;
    const results = await Promise.all([
      deliverNotificationEmail({ notificationId }, racing()),
      deliverNotificationEmail({ notificationId }, racing()),
    ]);
    expect(results.map((result) => result.unwrap().status).toSorted()).toEqual([
      "sent",
      "skipped",
    ]);
    expect(sent).toHaveLength(1);
    // The job again, once its record left the queue.
    expect(await deliver(email)).toEqual([
      { status: "skipped", reason: "not_claimed" },
    ]);
    expect(sent).toHaveLength(1);
  });

  test("a connection lost while sending is not tried again: the message may have gone", async () => {
    await resetPreferences();
    sent.length = 0;
    const { email } = await mentionInComment();
    const lost = new AwsRequestError({
      reason: "transport",
      message: "The connection was lost",
    });
    expect(
      await deliver(email, async () => await Promise.reject(lost)),
    ).toEqual([{ status: "uncertain", error: lost }]);
    expect(await deliver(email)).toEqual([
      { status: "skipped", reason: "not_claimed" },
    ]);
    expect(sent).toHaveLength(1);
  });

  test("a message the service turned away is tried again and sent", async () => {
    await resetPreferences();
    sent.length = 0;
    const { email } = await mentionInComment();
    const [notificationId = panicNoEmail()] = email;
    const throttled = new AwsRequestError({
      reason: "http-error",
      status: 429,
      message: "Too many requests",
    });
    // The queue tries a job again only when it rejects.
    const refusal = await rejectionOf(
      runNotificationEmailJob(
        { notificationId },
        delivery(async () => await Promise.reject(throttled)),
        async () => await Promise.reject(new Error("Nothing to remember")),
      ),
    );
    expect(refusal).toEqual(
      expect.objectContaining({
        _tag: "NotificationEmailRefusedError",
        cause: throttled,
      }),
    );
    expect(await claimedAtOf(notificationId)).toBeNull();
    expect((await deliver(email)).map(({ status }) => status)).toEqual([
      "sent",
    ]);
    expect(await claimedAtOf(notificationId)).toEqual(new Date(now));
  });

  test("a refused message is sent once although its claim could not be given back", async () => {
    await resetPreferences();
    sent.length = 0;
    const { email } = await mentionInComment();
    const [notificationId = panicNoEmail()] = email;
    const throttled = new AwsRequestError({
      reason: "http-error",
      status: 429,
      message: "Too many requests",
    });
    let data: NotificationEmailJobData = { notificationId };
    const remember = async (next: NotificationEmailJobData) => {
      data = next;
      await Promise.resolve();
    };
    await rejectionOf(
      runNotificationEmailJob(
        data,
        {
          ...delivery(async () => await Promise.reject(throttled)),
          release: async () => await Promise.reject(new Error("Unreachable")),
        },
        remember,
      ),
    );
    expect(await claimedAtOf(notificationId)).toEqual(new Date(now));
    expect(data).toEqual({ notificationId, refusedClaim: expect.any(String) });
    // Any other job still finds the email taken.
    expect(await deliver(email)).toEqual([
      { status: "skipped", reason: "not_claimed" },
    ]);
    sent.length = 0;
    await runNotificationEmailJob(data, delivery(), remember);
    expect(sent).toHaveLength(1);
    // The same job once more, on a clock that stood still.
    expect(await claimedAtOf(notificationId)).toEqual(new Date(now + 1));
    await runNotificationEmailJob(data, delivery(), remember);
    expect(sent).toHaveLength(1);
  });
});

describe("unsubscribe links", () => {
  test("the email's link turns off that kind's email for its recipient only", async () => {
    await resetPreferences();
    const token = await tokenFromNewEmail();
    const response = await postUnsubscribe(token, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "kind" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "unsubscribed",
      kind: "task_assigned",
      scope: "kind",
    });
    const recipient = await preferencesOf(ids.userA2);
    expect(recipient.task_assigned).toEqual({
      in_app: true,
      push: true,
      email: false,
    });
    expect(recipient.mention.email).toBe(true);
    expect((await preferencesOf(ids.userA1)).task_assigned.email).toBe(true);

    sent.length = 0;
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    expect(routed.email).toEqual([]);
    expect(routed.inbox).toHaveLength(1);
    await resetPreferences();
  });

  test("the page's second choice turns off email for every kind and nothing else", async () => {
    await resetPreferences();
    const token = await tokenFromNewEmail();
    const response = await postUnsubscribe(token, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "all" }),
    });
    expect(await response.json()).toEqual({
      status: "unsubscribed",
      kind: "task_assigned",
      scope: "all",
    });
    const after = await preferencesOf(ids.userA2);
    const defaults = resolveNotificationPreferences({});
    for (const kind of NOTIFICATION_KINDS) {
      expect(after[kind], kind).toEqual({ ...defaults[kind], email: false });
    }
    await resetPreferences();
  });

  test("a mail client's one-click unsubscribe turns off the link's kind", async () => {
    await resetPreferences();
    const token = await tokenFromNewEmail();
    const response = await postUnsubscribe(token, {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "unsubscribed",
      kind: "task_assigned",
      scope: "kind",
    });
    expect((await preferencesOf(ids.userA2)).task_assigned.email).toBe(false);
    expect((await preferencesOf(ids.userA2)).mention.email).toBe(true);
    await resetPreferences();
  });

  test("a link of a retired kind changes nothing, and still turns every email off", async () => {
    await resetPreferences();
    const payload = Buffer.from(
      JSON.stringify({
        expiresAt: now + EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS,
        kind: RETIRED_NOTIFICATION_KINDS[0],
        userId: ids.userA2,
      }),
    ).toString("base64url");
    const signature = createHmac("sha256", key)
      .update(`eu1.${payload}`)
      .digest("base64url");
    const post = async (scope: "kind" | "all") => {
      const response = await postUnsubscribe(`eu1.${payload}.${signature}`, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope }),
      });
      return await response.json();
    };

    expect(await post("kind")).toEqual({
      status: "unsubscribed",
      kind: null,
      scope: "kind",
    });
    expect(await preferencesOf(ids.userA2)).toEqual(
      resolveNotificationPreferences({}),
    );

    expect(await post("all")).toEqual({
      status: "unsubscribed",
      kind: null,
      scope: "all",
    });
    const after = await preferencesOf(ids.userA2);
    expect(NOTIFICATION_KINDS.filter((kind) => after[kind].email)).toEqual([]);
    await resetPreferences();
  });

  test("an altered link is refused and an expired one changes nothing", async () => {
    await resetPreferences();
    const token = await tokenFromNewEmail();
    const altered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    const refused = await postUnsubscribe(altered, {});
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({
      code: "email_unsubscribe_link_invalid",
    });

    const expired = createEmailUnsubscribeToken({
      key,
      kind: "task_assigned",
      now: now - EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS - 60_000,
      userId: ids.userA2,
    });
    const answered = await postUnsubscribe(expired, {});
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ status: "expired" });
    expect(await preferencesOf(ids.userA2)).toEqual(
      resolveNotificationPreferences({}),
    );
  });
});

const panicNoEmail = (): never => {
  throw new Error("The assignment sent no email");
};
