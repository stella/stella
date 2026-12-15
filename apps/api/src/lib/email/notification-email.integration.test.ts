import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { Temporal } from "@stll/time";

import { user } from "@/api/db/auth-schema";
import { entities, notifications } from "@/api/db/schema";
import { createUnsubscribeFromEmail } from "@/api/handlers/email-unsubscribe/unsubscribe";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readNotificationEmailAccount } from "@/api/lib/db/account-row";
import {
  createNotificationEmailDeps,
  deliverNotificationEmail,
} from "@/api/lib/email/notification-email-worker";
import type { NotificationEmail } from "@/api/lib/email/notification-email-worker";
import {
  createEmailUnsubscribeToken,
  EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS,
} from "@/api/lib/email/unsubscribe-token";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import {
  createNotificationsInTransaction,
  pingNotificationRecipients,
} from "@/api/lib/notifications";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { writeTaskAssignments } from "@/api/lib/tasks/assignment-membership";
import { taskAssignedNotifications } from "@/api/lib/tasks/assignment-notifications";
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
type RlsDatabase = NonNullable<
  Parameters<typeof createNotificationEmailDeps>[1]["rlsDatabase"]
>;
type ReadingDatabase = Parameters<typeof readNotificationEmailAccount>[0];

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

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  server = serveForTest(
    createHttpApp({
      routes: routes(
        {
          "/email-unsubscribe/:token": {
            POST: createUnsubscribeFromEmail({
              // The account update, on the test connection.
              turnOff: async (userId: SafeId<"user">, field) => {
                const rows = await testDb
                  .update(user)
                  .set({ [field]: false })
                  .where(eq(user.id, userId))
                  .returning({ id: user.id });
                return rows.length > 0;
              },
            }),
          },
        },
        { prefix: "/public" },
      ),
      middleware: [errorBoundary],
    }),
  );
  ids = fixture.ids;
});

afterAll(async () => {
  if (filed.length > 0) {
    await testDb.delete(notifications).where(inArray(notifications.id, filed));
  }
  if (tasks.length > 0) {
    await testDb.delete(entities).where(inArray(entities.id, tasks));
  }
  await testDb
    .update(user)
    .set({ emailNotifications: true })
    .where(inArray(user.id, [ids.userA1, ids.userA2]));
  await server.stop();
  await releaseRlsFixture();
});

const delivery = () =>
  createNotificationEmailDeps(asTestRaw<WorkerDatabase>(testDb), {
    rlsDatabase: asTestRaw<RlsDatabase>(testDb),
    apiBaseUrl: API_BASE,
    frontendUrl: FRONTEND,
    key,
    now: () => now,
    sendEmail: async (email) => {
      sent.push(email);
      return { type: "accepted_untracked" };
    },
  });

/** A new task in the second matter, where both members work. */
const newTask = async () => {
  const id = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id,
    workspaceId: ids.wsA2,
    kind: "task",
    name: "Draft the reply",
  });
  tasks.push(id);
  return id;
};

/**
 * One assignment as the task handlers write it, filed in the same
 * transaction; returns the notification ids queued for email after commit.
 */
const assign = async ({
  actor,
  assignee,
}: {
  actor: SafeId<"user">;
  assignee: SafeId<"user">;
}) => {
  const entityId = await newTask();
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
  const queued: SafeId<"notification">[] = [];
  pingNotificationRecipients(
    pings,
    () => undefined,
    (emailIds) => {
      queued.push(...emailIds);
    },
  );
  filed.push(
    ...pings.flatMap(({ emailNotificationIds }) => emailNotificationIds),
  );
  return queued;
};

const deliver = async (notificationIds: readonly SafeId<"notification">[]) =>
  await Promise.all(
    notificationIds.map(
      async (notificationId) =>
        await deliverNotificationEmail({ notificationId }, delivery()),
    ),
  );

/** The one-click token of a fresh email about a new assignment to userA2. */
const tokenFromNewEmail = async () => {
  sent.length = 0;
  await deliver(await assign({ actor: ids.userA1, assignee: ids.userA2 }));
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

const emailNotificationsOf = async (userId: SafeId<"user">) =>
  (
    await readNotificationEmailAccount(
      asTestRaw<ReadingDatabase>(testDb),
      userId,
    )
  )?.emailNotifications;

const tokenOf = (email: NotificationEmail) =>
  email.oneClickUnsubscribeUrl.split("/").at(-1) ?? "";

const setEmailNotifications = async (
  userId: SafeId<"user">,
  emailNotifications: boolean,
) => {
  await testDb
    .update(user)
    .set({ emailNotifications })
    .where(eq(user.id, userId));
};

describe("task assigned emails", () => {
  test("a colleague assigned a task gets one email naming who assigned it", async () => {
    sent.length = 0;
    const queued = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    expect(queued).toHaveLength(1);

    const results = await deliver(queued);
    expect(results.map(({ status }) => status)).toEqual(["sent"]);
    const [actor] = await testDb
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, ids.userA1));
    const [assignee] = await testDb
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, ids.userA2));
    expect(sent).toEqual([
      {
        to: assignee?.email ?? "",
        lang: "en",
        actorName: actor?.name ?? "",
        appUrl: `${FRONTEND}/workspaces/${ids.wsA2}`,
        unsubscribeUrl: expect.stringMatching(
          /^https:\/\/app\.example\.test\/unsubscribe#eu1\./u,
        ),
        oneClickUnsubscribeUrl: expect.stringMatching(
          /^https:\/\/api\.example\.test\/public\/email-unsubscribe\/eu1\./u,
        ),
      },
    ]);
  });

  test("assigning yourself emails nobody", async () => {
    expect(await assign({ actor: ids.userA1, assignee: ids.userA1 })).toEqual(
      [],
    );
  });

  test("with email notifications off, nothing is sent", async () => {
    sent.length = 0;
    await setEmailNotifications(ids.userA2, false);
    try {
      const queued = await assign({ actor: ids.userA1, assignee: ids.userA2 });
      expect(await deliver(queued)).toEqual([
        { status: "skipped", reason: "turned_off" },
      ]);
      expect(sent).toEqual([]);
    } finally {
      await setEmailNotifications(ids.userA2, true);
    }
  });

  test("a notification read before its email goes out sends nothing", async () => {
    sent.length = 0;
    const queued = await assign({ actor: ids.userA1, assignee: ids.userA2 });
    await testDb
      .update(notifications)
      .set({ readAt: new Date(now) })
      .where(inArray(notifications.id, queued));
    expect(await deliver(queued)).toEqual([
      { status: "skipped", reason: "not_unread" },
    ]);
    expect(sent).toEqual([]);
  });

  test("the email's unsubscribe link turns emails off for its recipient only", async () => {
    const token = await tokenFromNewEmail();
    const response = await postUnsubscribe(token, {
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "unsubscribed" });
    expect(await emailNotificationsOf(ids.userA2)).toBe(false);
    expect(await emailNotificationsOf(ids.userA1)).toBe(true);

    sent.length = 0;
    expect(
      await deliver(await assign({ actor: ids.userA1, assignee: ids.userA2 })),
    ).toEqual([{ status: "skipped", reason: "turned_off" }]);
    expect(sent).toEqual([]);
    await setEmailNotifications(ids.userA2, true);
  });

  test("a mail client's one-click unsubscribe turns emails off", async () => {
    const token = await tokenFromNewEmail();
    const response = await postUnsubscribe(token, {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "unsubscribed" });
    expect(await emailNotificationsOf(ids.userA2)).toBe(false);
    await setEmailNotifications(ids.userA2, true);
  });

  test("an altered link is refused and an expired one changes nothing", async () => {
    const token = await tokenFromNewEmail();
    const altered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    const refused = await postUnsubscribe(altered, {});
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({
      code: "email_unsubscribe_link_invalid",
    });

    const expired = createEmailUnsubscribeToken({
      key,
      now: now - EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS - 60_000,
      setting: "email_notifications",
      userId: ids.userA2,
    });
    const answered = await postUnsubscribe(expired, {});
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ status: "expired" });
    expect(await emailNotificationsOf(ids.userA2)).toBe(true);
  });
});

const panicNoEmail = (): never => {
  throw new Error("The assignment sent no email");
};
