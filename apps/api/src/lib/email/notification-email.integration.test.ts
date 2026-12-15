import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { user } from "@/api/db/auth-schema";
import { entities, notifications } from "@/api/db/schema";
import { verifyUnsubscribeCaller } from "@/api/handlers/email-unsubscribe/unsubscribe";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  readNotificationEmailAccount,
  turnOffEmailNotifications,
} from "@/api/lib/db/account-row";
import {
  createNotificationEmailDeps,
  deliverNotificationEmail,
} from "@/api/lib/email/notification-email-worker";
import type { NotificationEmail } from "@/api/lib/email/notification-email-worker";
import { EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS } from "@/api/lib/email/unsubscribe-token";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import {
  createNotificationsInTransaction,
  pingNotificationRecipients,
} from "@/api/lib/notifications";
import { writeTaskAssignments } from "@/api/lib/tasks/assignment-membership";
import { taskAssignedNotifications } from "@/api/lib/tasks/assignment-notifications";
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
type UpdatingDatabase = NonNullable<
  Parameters<typeof turnOffEmailNotifications>[1]
>;
type ReadingDatabase = Parameters<typeof readNotificationEmailAccount>[0];

const API_BASE = "https://api.example.test";
const FRONTEND = "https://app.example.test";
const key = new Uint8Array(32).fill(3);
const now = Date.UTC(2026, 11, 15, 9, 0, 0);

let testDb: TestDatabase;
let ids: TestIds;
const tasks: SafeId<"entity">[] = [];
const filed: SafeId<"notification">[] = [];
const sent: NotificationEmail[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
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
  await releaseRlsFixture();
});

const delivery = () =>
  createNotificationEmailDeps(asTestRaw<WorkerDatabase>(testDb), {
    rlsDatabase: asTestRaw<RlsDatabase>(testDb),
    apiBaseUrl: API_BASE,
    frontendUrl: FRONTEND,
    key,
    now: () => now,
    send: async (email) => {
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
        unsubscribeUrl: expect.stringStartingWith(`${FRONTEND}/unsubscribe#`),
        oneClickUnsubscribeUrl: expect.stringStartingWith(
          `${API_BASE}/v1/email-unsubscribe/`,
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
    sent.length = 0;
    await deliver(await assign({ actor: ids.userA1, assignee: ids.userA2 }));
    const email = sent.at(0);
    if (email === undefined) {
      throw new Error("The assignment sent no email");
    }
    const token = tokenOf(email);
    expect(email.unsubscribeUrl.endsWith(`#${token}`)).toBe(true);

    const caller = verifyUnsubscribeCaller(
      {
        params: { token },
        query: {},
        body: undefined,
        request: new Request(API_BASE),
      },
      { key, now },
    );
    if (caller.isErr() || caller.value.status !== "valid") {
      throw new Error("The email's own link was refused");
    }
    expect(caller.value.userId).toBe(ids.userA2);
    expect(
      await turnOffEmailNotifications(
        caller.value.userId,
        asTestRaw<UpdatingDatabase>(testDb),
      ),
    ).toBe(true);

    expect(
      (
        await readNotificationEmailAccount(
          asTestRaw<ReadingDatabase>(testDb),
          ids.userA2,
        )
      )?.emailNotifications,
    ).toBe(false);
    expect(
      (
        await readNotificationEmailAccount(
          asTestRaw<ReadingDatabase>(testDb),
          ids.userA1,
        )
      )?.emailNotifications,
    ).toBe(true);

    sent.length = 0;
    expect(
      await deliver(await assign({ actor: ids.userA1, assignee: ids.userA2 })),
    ).toEqual([{ status: "skipped", reason: "turned_off" }]);
    expect(sent).toEqual([]);
    await setEmailNotifications(ids.userA2, true);
  });

  test("an altered or expired link changes nothing", async () => {
    sent.length = 0;
    await deliver(await assign({ actor: ids.userA1, assignee: ids.userA2 }));
    const token = tokenOf(sent.at(0) ?? panicNoEmail());
    const raw = (value: string) => ({
      params: { token: value },
      query: {},
      body: undefined,
      request: new Request(API_BASE),
    });
    const altered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    const refused = verifyUnsubscribeCaller(raw(altered), { key, now });
    expect(refused.isErr() && refused.error.status).toBe(404);
    expect(
      verifyUnsubscribeCaller(raw(token), {
        key,
        now: now + EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS + 1,
      }),
    ).toMatchObject({ value: { status: "expired" } });
    expect(
      (
        await readNotificationEmailAccount(
          asTestRaw<ReadingDatabase>(testDb),
          ids.userA2,
        )
      )?.emailNotifications,
    ).toBe(true);
  });
});

const panicNoEmail = (): never => {
  throw new Error("The assignment sent no email");
};
