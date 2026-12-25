import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";

import type {
  ChatLastRunOn,
  ChatLastRunOnUpdate,
} from "@stll/api-contract/chat-run-target";

import { chatRunOnUserChoices } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import updateMyChatRunOn from "@/api/handlers/organization-settings/my-chat-run-on/update";
import type { SafeId } from "@/api/lib/branded-types";
import { readChatLastRunOn } from "@/api/lib/chat/last-run-on";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const audit = mock(async (_tx: unknown, _event: unknown) => {});

// timeout: PGlite database bootstrap and tenant fixture seeding
beforeAll(
  async () => {
    const fixture = await getRlsFixture();
    testDb = fixture.testDb;
    ids = fixture.ids;
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  await releaseRlsFixture();
});

beforeEach(async () => {
  audit.mockClear();
  await testDb
    .delete(chatRunOnUserChoices)
    .where(eq(chatRunOnUserChoices.organizationId, ids.orgA));
});

const CLOUD = { kind: "cloud" } as const satisfies ChatLastRunOn;
const CODEX = {
  kind: "local",
  harness: "codex",
  model: "gpt-5.5",
  reasoningEffort: null,
} as const satisfies ChatLastRunOn;

const dbOf = (userId: SafeId<"user">) =>
  driverScopedDb(createScopedDb(testDb, [], ids.orgA, userId));

const choose = async (
  userId: SafeId<"user">,
  lastRunOn: ChatLastRunOn,
  origin: ChatLastRunOnUpdate["origin"] = "picked",
) => {
  const scopedDb = dbOf(userId);
  return await updateMyChatRunOn.handler(
    createTestHandlerContext<Parameters<typeof updateMyChatRunOn.handler>[0]>({
      audit,
      scopedDb,
      safeDb: toSafeDbMock(scopedDb),
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
      body: { lastRunOn, origin },
    }),
  );
};

/** What `reader` finds of the choice `userId` made. */
const readAs = async (reader: SafeId<"user">, userId = reader) =>
  await dbOf(reader)(
    async (tx) =>
      await readChatLastRunOn(tx, { organizationId: ids.orgA, userId }),
  );

test("a pick replaces the last one, and its owner alone reads it", async () => {
  expect(await readAs(ids.userA1)).toBeNull();
  expect(await choose(ids.userA1, CLOUD)).toEqual({ lastRunOn: CLOUD });
  expect(await choose(ids.userA1, CODEX)).toEqual({ lastRunOn: CODEX });
  expect(await choose(ids.userA2, CLOUD)).toEqual({ lastRunOn: CLOUD });
  expect(await readAs(ids.userA1)).toEqual(CODEX);
  expect(await readAs(ids.userA2)).toEqual(CLOUD);
  expect(await readAs(ids.userA2, ids.userA1)).toBeNull();
});

test("each change is audited with what it replaced, and the same pick is not", async () => {
  await choose(ids.userA1, CLOUD);
  await choose(ids.userA1, CLOUD);
  await choose(ids.userA1, CODEX);
  expect(audit.mock.calls.map(([, event]) => event)).toEqual(
    [
      { old: null, new: CLOUD },
      { old: CLOUD, new: CODEX },
    ].map((chatLastRunOn): unknown =>
      expect.objectContaining({
        resourceId: ids.userA1,
        changes: { chatLastRunOn },
      }),
    ),
  );
});

test("a choice a browser remembered is taken over once, never over a stored one", async () => {
  expect(await choose(ids.userA1, CLOUD, "browser")).toEqual({
    lastRunOn: CLOUD,
  });
  expect(await choose(ids.userA1, CODEX, "browser")).toEqual({
    lastRunOn: CLOUD,
  });
  expect(await readAs(ids.userA1)).toEqual(CLOUD);
});

test("a model changed where a chat runs updates the choice of that agent, and never chooses the place", async () => {
  const adjusted: ChatLastRunOn = {
    ...CODEX,
    model: "gpt-5.5-mini",
    reasoningEffort: "high",
  };
  // Nothing chosen yet, and then another place: both stand.
  expect(await choose(ids.userA1, adjusted, "adjusted")).toEqual({
    lastRunOn: null,
  });
  await choose(ids.userA1, CLOUD);
  expect(await choose(ids.userA1, adjusted, "adjusted")).toEqual({
    lastRunOn: CLOUD,
  });
  await choose(ids.userA1, { ...CODEX, harness: "claude-code" });
  await choose(ids.userA1, adjusted, "adjusted");
  expect(await readAs(ids.userA1)).toMatchObject({ harness: "claude-code" });

  await choose(ids.userA1, CODEX);
  expect(await choose(ids.userA1, adjusted, "adjusted")).toEqual({
    lastRunOn: adjusted,
  });
  expect(await readAs(ids.userA1)).toEqual(adjusted);
});
