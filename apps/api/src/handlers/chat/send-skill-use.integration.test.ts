import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";

import { libraryUsageEvents } from "@/api/db/schema";
import {
  createFirstSendHarness,
  type FirstSendHarness,
} from "@/api/tests/helpers/chat-first-send";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

// A send counts the installed skills it hands its run, once per message,
// through the real send path and database.

let harness: FirstSendHarness;
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

beforeAll(async () => {
  fixture = await getRlsFixture();
  harness = await createFirstSendHarness({
    ids: fixture.ids,
    testDb: fixture.testDb,
  });
});

afterEach(async () => {
  await harness.resetThreads();
});

afterAll(async () => {
  await harness.dispose();
  await releaseRlsFixture();
});

/** The uses of the harness skill a message was counted for. */
const skillUsesOf = async (messageId: string) =>
  await fixture.testDb
    .select({ userId: libraryUsageEvents.userId })
    .from(libraryUsageEvents)
    .where(
      and(
        eq(libraryUsageEvents.itemId, harness.activeValues.activeSkill.skillId),
        eq(libraryUsageEvents.operationKey, `chat-message:${messageId}`),
      ),
    );

describe("a send counts the skills it hands its run", () => {
  test("the skill a chat is active in counts once for the message", async () => {
    const { messageId, outcome } = await harness.send({
      carried: harness.carryingOnly.activeSkill,
      scope: "global",
      threadId: harness.newDraftThreadId(),
    });

    expect(outcome).toMatchObject({ ok: true });
    expect(await skillUsesOf(messageId)).toEqual([
      { userId: fixture.ids.userA1 },
    ]);
  });

  test("a skill the message requests counts once, also when it is active", async () => {
    const { skillName } = harness.activeValues.activeSkill;
    const { messageId, outcome } = await harness.send({
      carried: harness.carryingOnly.activeSkill,
      scope: "global",
      text: `Use [the review](#stella-skill-ref=${skillName}).`,
      threadId: harness.newDraftThreadId(),
    });

    expect(outcome).toMatchObject({ ok: true });
    expect(await skillUsesOf(messageId)).toHaveLength(1);
  });

  test("a send handing no skill counts none", async () => {
    const { messageId, outcome } = await harness.send({
      carried: {},
      scope: "global",
      threadId: harness.newDraftThreadId(),
    });

    expect(outcome).toMatchObject({ ok: true });
    expect(await skillUsesOf(messageId)).toEqual([]);
  });
});
