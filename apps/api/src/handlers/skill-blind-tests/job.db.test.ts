import { Result } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { SkillBlindTestStatus } from "@stll/api-contract/skill-blind-test";

import { agentSkills, skillBlindTests } from "@/api/db/schema";
import { startBlindTestJob } from "@/api/handlers/skill-blind-tests/job";
import { createSafeId } from "@/api/lib/branded-types";
import * as queue from "@/api/lib/skill-blind-tests/run-queue";
import { insertTestSkill } from "@/api/tests/helpers/agent-skill-db";
import { memberSafeDb } from "@/api/tests/helpers/application-role-db";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { skillBlindTestStateFields } from "@/api/tests/helpers/skill-blind-test-state-fields";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);
afterAll(async () => await releaseRlsFixture());

const SEALED = Buffer.from("sealed");

/** Starts a blind test whose queue fails once the test is in the given state. */
const startWhileQueueFails = async (status: SkillBlindTestStatus) => {
  const { testDb, ids } = fixture;
  const { orgA: organizationId, wsA1: workspaceId, userA1: userId } = ids;
  const id = createSafeId<"skillBlindTest">();
  const own = eq(skillBlindTests.id, id);
  const skillId = await insertTestSkill(testDb, { organizationId, userId });
  await testDb.insert(skillBlindTests).values({
    id,
    organizationId,
    workspaceId,
    userId,
    skillId,
    skillContentHash: "0".repeat(64),
    status: "queued",
    ...skillBlindTestStateFields("queued"),
    documentCount: 1,
    promptVersion: 1,
    confirmedUnits: 1,
    packetCiphertext: SEALED,
    packetIv: SEALED,
    outcomeCiphertext: SEALED,
    outcomeIv: SEALED,
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
  });
  const enqueue = spyOn(queue, "enqueueSkillBlindTest").mockImplementation(
    committedEnqueue("enqueueSkillBlindTest", async () => {
      await testDb
        .update(skillBlindTests)
        .set({ status, ...skillBlindTestStateFields(status) })
        .where(own);
      await Promise.reject(new DOMException("No answer", "TimeoutError"));
    }),
  );
  try {
    const started = await startBlindTestJob(
      { id, organizationId, userId, workspaceId },
      {
        safeDb: memberSafeDb(testDb, {
          organizationId,
          workspaceIds: [workspaceId],
          userId,
        }),
      },
    );
    const stored = await testDb
      .select({
        status: skillBlindTests.status,
        errorCode: skillBlindTests.errorCode,
      })
      .from(skillBlindTests)
      .where(own);
    return { started, stored };
  } finally {
    enqueue.mockRestore();
    await testDb.delete(skillBlindTests).where(own);
    await testDb.delete(agentSkills).where(eq(agentSkills.id, skillId));
  }
};

test("a blind test the queue did not take is failed", async () => {
  const { started, stored } = await startWhileQueueFails("queued");
  expect(stored).toEqual([{ status: "failed", errorCode: "enqueue_failed" }]);
  expect(Result.isError(started) ? started.error : null).toMatchObject({
    status: 503,
  });
});

test("a blind test that is already running goes on when the queue does not answer", async () => {
  const { started, stored } = await startWhileQueueFails("running");
  expect(stored).toEqual([{ status: "running", errorCode: null }]);
  expect(Result.isOk(started)).toBe(true);
});

test("a blind test stopped while the queue did not answer is not started", async () => {
  const { started, stored } = await startWhileQueueFails("stopped");
  expect(stored).toEqual([{ status: "stopped", errorCode: null }]);
  expect(Result.isError(started) ? started.error : null).toMatchObject({
    status: 503,
  });
});
