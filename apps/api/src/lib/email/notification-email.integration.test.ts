import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { NOTIFICATION_CHANNEL } from "@stll/api-contract/notification-preferences";
import type { NotificationChannel } from "@stll/api-contract/notification-preferences";
import { NOTIFICATION_KINDS } from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";
import { Temporal } from "@stll/time";

import { user } from "@/api/db/auth-schema";
import {
  entities,
  notifications,
  organizationSettings,
  workspaces,
} from "@/api/db/schema";
import { createUnsubscribeFromEmail } from "@/api/handlers/email-unsubscribe/unsubscribe";
import { readUnreadCountInTx } from "@/api/handlers/notifications/read-model";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  readNotificationEmailAccount,
  writeNotificationOverrides,
} from "@/api/lib/db/account-row";
import {
  createNotificationEmailDeps,
  deliverNotificationEmail,
} from "@/api/lib/email/notification-email-worker";
import type { NotificationEmail } from "@/api/lib/email/notification-email-worker";
import type { EmailSendOutcome } from "@/api/lib/email/transport";
import {
  createEmailUnsubscribeToken,
  EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS,
} from "@/api/lib/email/unsubscribe-token";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import { NOTIFICATION_DETAIL_MAX_LENGTH } from "@/api/lib/notifications/notification-details";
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
import { writeTaskAssignments } from "@/api/lib/tasks/assignment-membership";
import { taskAssignedNotifications } from "@/api/lib/tasks/assignment-notifications";
import { applicationRoleDatabase } from "@/api/tests/helpers/application-role-db";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestServer } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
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

let testDb: TestDatabase;
let ids: TestIds;
let server: TestServer;
const tasks: SafeId<"entity">[] = [];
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

beforeAll(async () => {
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
  await resetPreferences();
  await setDetailsHidden(false);
  await setEmailVerified(false);
  await server.stop();
  await releaseRlsFixture();
});

const ACCEPTED: EmailSendOutcome = { type: "accepted_untracked" };

const delivery = (outcome: EmailSendOutcome = ACCEPTED) =>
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
      return outcome;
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
      workspaceId: ids.wsA2,
      assignments: [
        { entityId, userId: assignee, role: TASK_ASSIGNEE_ROLE.ASSIGNEE },
      ],
    });
    return await createNotificationsInTransaction(
      await taskAssignedNotifications(tx, {
        actorUserId: actor,
        workspaceId: ids.wsA2,
        written,
      }),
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
  outcome?: EmailSendOutcome,
) =>
  await Promise.all(
    notificationIds.map(
      async (notificationId) =>
        await deliverNotificationEmail({ notificationId }, delivery(outcome)),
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
    expect(await deliver(routed.email, { type: "skipped" })).toEqual([
      { status: "skipped", reason: "suppressed" },
    ]);
    expect(sent).toHaveLength(1);
  });

  test("a notification read before its email goes out sends nothing", async () => {
    await resetPreferences();
    sent.length = 0;
    const routed = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    await testDb
      .update(notifications)
      .set({ readAt: new Date(now) })
      .where(inArray(notifications.id, routed.email));
    expect(await deliver(routed.email)).toEqual([
      { status: "skipped", reason: "not_unread" },
    ]);
    expect(sent).toEqual([]);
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
