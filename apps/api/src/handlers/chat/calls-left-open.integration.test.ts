import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { chatMessages, chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  isChatPart,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import { UNRESOLVED_CALL_ERROR } from "@/api/handlers/chat/chat-turn-settlement";
import type { ChatPart } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { isRecord } from "@/api/lib/type-guards";
import { asks, SIDE } from "@/api/tests/helpers/answer-again-chats";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });

// Once a turn has settled, no call of its answer stays open: the page, the
// stored thread and the model all read the same closed call, and nothing runs
// or answers it afterwards.

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const open = async () => {
  const { ids, testDb } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const harness = createApprovalHarness({
    ids,
    model: installScriptedProvider({ testState }),
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  return { client: await harness.openWebClient(threadId), harness, threadId };
};

const SERVER_CALL_ID = "call-server";

const DONE = { finishReason: "stop", text: "Done.", type: "text" } as const;

const SERVER_CALL = {
  toolCallId: SERVER_CALL_ID,
  toolName: APPROVAL_TOOL_NAME,
};
const { type: _type, ...PAGE_CALL } = asks(SIDE);

const leftOpen = [
  {
    call: { ...SERVER_CALL, arguments: approvalToolArguments("NDA") },
    kind: "a server call with whole arguments",
  },
  {
    call: { ...SERVER_CALL, arguments: '{"name":"ND', cutInArguments: true },
    kind: "a server call cut inside its arguments",
  },
  { call: PAGE_CALL, kind: "a question for the page" },
] as const;

type LeftOpenCall = (typeof leftOpen)[number]["call"];

/** A response the provider's filter ends once it has written `call`. */
const filtered = (call: LeftOpenCall) => ({
  finishReason: "content_filter" as const,
  text: "Here is the draft",
  toolCalls: [call],
  type: "step" as const,
});

type Opened = Awaited<ReturnType<typeof open>>;

const storedCall = async (
  { harness, threadId }: Pick<Opened, "harness" | "threadId">,
  toolCallId: string,
) =>
  (await harness.readThreadMessages(threadId))
    .flatMap(({ parts }) => parts)
    .find((part) => part.type === "tool-call" && part.id === toolCallId);

/** What the thread's last request says of the call. */
const resultsSent = (
  { harness, threadId }: Pick<Opened, "harness" | "threadId">,
  toolCallId: string,
) =>
  (harness.promptsOf(threadId).at(-1) ?? [])
    .map((message): unknown => JSON.parse(message))
    .filter(
      (message) =>
        isRecord(message) &&
        message["role"] === "tool" &&
        message["toolCallId"] === toolCallId,
    );

/** `part` as an earlier release stored it: a call open, without a result. */
const reopened = (part: ChatPart): ChatPart[] => {
  if (part.type === "tool-result") {
    return [];
  }
  if (part.type !== "tool-call") {
    return [part];
  }
  const { output: _output, ...call } = part;
  const candidate: unknown = { ...call, state: "input-complete" };
  return isChatPart(candidate)
    ? [candidate]
    : expect.unreachable("A reopened call must remain a chat part");
};

const CLOSED_RESULT = [
  expect.objectContaining({
    content: expect.stringContaining(UNRESOLVED_CALL_ERROR),
  }),
];

describe("a call its settled turn left open", () => {
  test.each(leftOpen)(
    "$kind is closed on the page, in the thread and for the model",
    async ({ call }) => {
      const analytics = installRecordingAnalytics();
      const { client, harness, threadId } = await open();
      try {
        harness.script(threadId, [filtered(call)]);
        await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
        await harness.expectSoundWebClient({ client, threadId });
        expect(
          await storedCall({ harness, threadId }, call.toolCallId),
        ).toMatchObject({
          output: { error: UNRESOLVED_CALL_ERROR },
          state: "error",
        });
        const page = await harness.openWebClient(threadId);
        try {
          harness.script(threadId, [DONE]);
          await page.sendUserMessage(Bun.randomUUIDv7(), "Now the cover note");
          await harness.expectSoundWebClient({ client: page, threadId });
        } finally {
          page.dispose();
        }
        expect(resultsSent({ harness, threadId }, call.toolCallId)).toEqual(
          CLOSED_RESULT,
        );
        expect(harness.executions).toEqual([]);
        expect(
          analytics
            .exceptions()
            .map(({ properties }) => properties.$exception_type),
        ).not.toContain("ChatTurnUnsettledToolCallError");
      } finally {
        client.dispose();
        await harness.close();
        analytics.restore();
      }
    },
  );

  test.each([leftOpen[0], leftOpen[2]])(
    "$kind stored open still lets the chat go on",
    async ({ call }) => {
      const { client, harness, threadId } = await open();
      try {
        harness.script(threadId, [filtered(call)]);
        await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
        const answer =
          (await harness.readThreadMessages(threadId)).find(
            ({ role }) => role === "assistant",
          ) ?? expect.unreachable("The turn stored no answer");
        await fixture.testDb
          .update(chatMessages)
          .set({
            content: toPersistedChatMessageContentV3({
              data: answer.parts.flatMap(reopened),
              metadata: answer.metadata,
            }),
          })
          .where(eq(chatMessages.id, answer.id));
        expect(
          await storedCall({ harness, threadId }, call.toolCallId),
        ).toMatchObject({ state: "input-complete" });

        const page = await harness.openWebClient(threadId);
        try {
          harness.script(threadId, [DONE]);
          await page.sendUserMessage(Bun.randomUUIDv7(), "Now the cover note");
        } finally {
          page.dispose();
        }
        expect(resultsSent({ harness, threadId }, call.toolCallId)).toEqual(
          CLOSED_RESULT,
        );
        expect(
          (await harness.readThreadMessages(threadId)).at(-1)?.parts,
        ).toContainEqual(expect.objectContaining({ content: "Done." }));
        expect(harness.executions).toEqual([]);
      } finally {
        client.dispose();
        await harness.close();
      }
    },
  );
});
