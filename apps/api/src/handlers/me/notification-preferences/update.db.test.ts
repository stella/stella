import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { inArray } from "drizzle-orm";
import * as v from "valibot";

import { user as authUser } from "@/api/db/auth-schema";
import { createUpdateNotificationPreferences } from "@/api/handlers/me/notification-preferences/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  readNotificationOverrides,
  writeNotificationOverrides,
} from "@/api/lib/db/account-row";
import { answerNotificationPreferences } from "@/api/lib/notifications/notification-preferences";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type UpdatePreferences = ReturnType<typeof createUpdateNotificationPreferences>;
type UpdatePreferencesCtx = Parameters<UpdatePreferences["handler"]>[0];
type OwnerDatabase = Parameters<typeof writeNotificationOverrides>[0];
type ReadingDatabase = Parameters<typeof readNotificationOverrides>[0];

let testDb: TestDatabase;
let updatePreferences: UpdatePreferences;
let createdUserIds: SafeId<"user">[] = [];

beforeAll(async () => {
  testDb = await getTestDb();
  updatePreferences = createUpdateNotificationPreferences(
    async (id, change) =>
      await writeNotificationOverrides(
        asTestRaw<OwnerDatabase>(testDb),
        id,
        change,
      ),
  );
});

afterEach(async () => {
  if (createdUserIds.length > 0) {
    await testDb.delete(authUser).where(inArray(authUser.id, createdUserIds));
    createdUserIds = [];
  }
});

afterAll(async () => {
  await releaseTestDb();
});

/** A person who has changed nothing yet; each test starts from its own. */
const createUser = async (): Promise<SafeId<"user">> => {
  const id = toSafeId<"user">(`notification-prefs-${Bun.randomUUIDv7()}`);
  await testDb
    .insert(authUser)
    .values({ id, email: `${id}@example.test`, name: "Preferences test user" });
  createdUserIds.push(id);
  return id;
};

const update = async (
  currentUserId: SafeId<"user">,
  body: UpdatePreferencesCtx["body"],
) =>
  await updatePreferences.handler(
    asTestRaw<UpdatePreferencesCtx>({
      body,
      request: new Request(
        "https://example.test/v1/me/notification-preferences",
        { method: "PATCH" },
      ),
      route: "/v1/me/notification-preferences" satisfies ApiRoutePath,
      // Any member sets their own preferences, as the route requires.
      memberRole: sessionMemberRole("member"),
      user: { id: currentUserId },
    }),
  );

const overridesOf = async (id: SafeId<"user">) =>
  (
    await readNotificationOverrides(asTestRaw<ReadingDatabase>(testDb), [id])
  ).get(id) ?? {};

describe("notification preference updates", () => {
  test("the body names one known kind, one known channel and a switch", () => {
    const schema = updatePreferences.config.body;
    expect(
      v.is(schema, { kind: "mention", channel: "email", enabled: false }),
    ).toBe(true);
    for (const body of [
      { kind: "everything", channel: "email", enabled: false },
      { kind: "flow_run_completed", channel: "email", enabled: false },
      { kind: "mention", channel: "fax", enabled: false },
      { kind: "mention", channel: "email", enabled: "no" },
      {
        kind: "mention",
        channel: "email",
        enabled: false,
        userId: "someone-else",
      },
    ]) {
      expect(v.is(schema, body), JSON.stringify(body)).toBe(false);
    }
  });

  test("a change returns the whole matrix and stores only what differs from the defaults", async () => {
    const userId = await createUser();
    const result = await update(userId, {
      kind: "announcement",
      channel: "email",
      enabled: true,
    });
    const expected = answerNotificationPreferences({
      announcement: { email: true },
    });
    expect(result).toEqual({ preferences: expected });
    expect(await overridesOf(userId)).toEqual({
      announcement: { email: true },
    });

    // Back to the default: nothing is stored for the cell.
    await update(userId, {
      kind: "announcement",
      channel: "email",
      enabled: false,
    });
    expect(await overridesOf(userId)).toEqual({});
  });

  test("concurrent changes to different cells both stick", async () => {
    const userId = await createUser();
    await Promise.all([
      update(userId, { kind: "mention", channel: "push", enabled: false }),
      update(userId, {
        kind: "task_assigned",
        channel: "email",
        enabled: false,
      }),
      update(userId, {
        kind: "report_export_succeeded",
        channel: "push",
        enabled: true,
      }),
    ]);
    expect(await overridesOf(userId)).toEqual({
      mention: { push: false },
      task_assigned: { email: false },
      report_export_succeeded: { push: true },
    });
  });

  test("a change touches only the caller's row", async () => {
    const userId = await createUser();
    const otherUserId = await createUser();
    await update(userId, {
      kind: "mention",
      channel: "in_app",
      enabled: false,
    });
    expect(await overridesOf(userId)).toEqual({ mention: { in_app: false } });
    expect(await overridesOf(otherUserId)).toEqual({});
  });

  test("an account that no longer exists is not found", async () => {
    const answer = await update(
      toSafeId<"user">(`notification-prefs-gone-${Bun.randomUUIDv7()}`),
      { kind: "mention", channel: "email", enabled: false },
    );
    expect(answer).toBeInstanceOf(HttpStatusResponse);
    expect(answer instanceof HttpStatusResponse ? answer.code : null).toBe(404);
  });
});
