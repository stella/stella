import { EventType, StreamProcessor } from "@tanstack/ai";
import { afterAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { agentSkills, chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { SKILL_INVOCATION } from "@/api/lib/agent-skills/invocation";
import { toSafeId } from "@/api/lib/branded-types";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { readClientStreamChunks } from "@/api/tests/helpers/chat-live-view";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});
afterAll(async () => {
  await releaseRlsFixture();
});

test("one notice lookup covers the active, requested and tool-loaded skills and survives the round trip", async () => {
  const { ids, testDb } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const skill = () => ({
    id: toSafeId<"agentSkill">(Bun.randomUUIDv7()),
    slug: `review-${Bun.randomUUIDv7()}`,
  });
  const active = skill();
  const requested = skill();
  const loaded = skill();
  const catalogOnly = skill();
  const skills = [active, requested, loaded, catalogOnly];
  const queries: string[][] = [];
  const notice = {
    signalId: toSafeId<"signal">(Bun.randomUUIDv7()),
    provision: "§ 204/1 o. s. ř.",
    inForce: null,
    review: null,
  };
  const harness = createApprovalHarness({
    ids,
    testDb,
    scopedDb,
    safeDb: toSafeDbMock(scopedDb),
    model: installScriptedProvider({ testState }),
    loadSkillLawNotices: async ({ skillIds }) => {
      queries.push([...skillIds]);
      return await Promise.resolve([notice]);
    },
  });
  try {
    await testDb.insert(agentSkills).values(
      skills.map(({ id, slug }) => ({
        id,
        slug,
        organizationId: ids.orgA,
        userId: ids.userA1,
        scope: "private" as const,
        origin: "authored" as const,
        name: slug,
        invocation:
          id === requested.id ? SKILL_INVOCATION.manual : SKILL_INVOCATION.auto,
        description: "Review appeal time limits.",
        body: "Check the period before answering.",
        contentHash: "a".repeat(64),
        metadata: {},
        enabled: true,
      })),
    );
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      title: "Appeal",
      userId: ids.userA1,
      workspaceId: null,
      activeSkill: { skillId: active.id, skillName: active.slug },
    });
    const answer = "Check the period.";
    harness.script(threadId, [
      {
        type: "tool-call",
        toolName: "load-skill",
        arguments: JSON.stringify({ skillName: loaded.slug }),
        toolCallId: "call-review",
      },
      { type: "text", finishReason: "stop", text: answer },
    ]);
    const runId = `run-${Bun.randomUUIDv7()}`;
    const response = await harness.sendUnchecked(
      harness.sendContext({
        threadId,
        runId,
        message: {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          parts: [
            {
              type: "text",
              content: `Use [appeal](#stella-skill-ref=${requested.slug}) and [time](#stella-skill-ref=${active.slug}).`,
            },
          ],
          role: "user",
        },
      }),
    );
    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) {
      return;
    }
    const chunks = await readClientStreamChunks({ response, runId, threadId });
    const live: unknown[] = [];
    const processor = new StreamProcessor({
      events: {
        onStreamEnd: (message) => {
          live.push(message.metadata?.["skillLawNotices"]);
        },
      },
    });
    for (const chunk of chunks) {
      processor.processChunk(chunk);
    }
    processor.finalizeStream();
    expect(chunks.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(await harness.awaitSettledTurns(threadId)).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries.at(0)?.toSorted()).toEqual(
      [active.id, requested.id, loaded.id].toSorted(),
    );
    const stored = await harness.lastAssistant(threadId);
    expect(stored.metadata?.skillLawNotices).toEqual([notice]);
    expect(live.at(-1)).toEqual(stored.metadata?.skillLawNotices);
    expect(
      stored.parts
        .flatMap((part) => (part.type === "text" ? [part.content] : []))
        .join(""),
    ).toBe(answer);
  } finally {
    await harness.close();
    await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
    await testDb.delete(agentSkills).where(
      inArray(
        agentSkills.id,
        skills.map(({ id }) => id),
      ),
    );
  }
});
