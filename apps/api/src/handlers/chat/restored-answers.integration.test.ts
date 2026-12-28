import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { CONNECT_CONNECTOR_TOOL_NAME } from "@stll/api-contract/chat-connector";
import { REQUEST_SECRET_TOOL_NAME } from "@stll/api-contract/chat-secret";
import { createTestState } from "@stll/test-state";

import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { storeChatSecret } from "@/api/handlers/chat/chat-secrets";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  ADMISSION_LOSSES,
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  pendingApprovalCallOf,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

// A continuation that loses its admission before its run produces anything
// hands the turn back: the card the member answered asks again. The page then
// takes another answer to it, the same or a different one, and the server
// runs the call for that answer alone.

const testState = createTestState({ file: import.meta.path, config: env });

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
  return {
    client: await harness.openWebClient(threadId),
    harness,
    scopedDb,
    threadId,
  };
};

const CALL_ID = "call-asked";

const askedStates = (messages: readonly { parts: readonly object[] }[]) =>
  (messages.at(-1)?.parts ?? []).flatMap((part) =>
    "state" in part && "id" in part && part.id === CALL_ID ? [part.state] : [],
  );

const DECISIONS = [
  { first: true, second: true },
  { first: true, second: false },
  { first: false, second: false },
  { first: false, second: true },
] as const;

describe.each(ADMISSION_LOSSES)(
  "an answer whose admission is lost: %s",
  (loss) => {
    test.each(DECISIONS)(
      "asks for the approval again: %p",
      async (decisions) => {
        const { client, harness, threadId } = await open();
        try {
          harness.script(threadId, [
            {
              arguments: approvalToolArguments("NDA"),
              toolCallId: CALL_ID,
              toolName: APPROVAL_TOOL_NAME,
              type: "tool-call",
            },
          ]);
          await client.sendUserMessage(Bun.randomUUIDv7(), "Delete the NDA");
          const asked = await harness.lastAssistant(threadId);
          const turn = await fixture.testDb.query.chatTurns.findFirst({
            where: { threadId: { eq: threadId } },
            columns: { runId: true },
          });
          const askedRunId = turn?.runId ?? panic("The asking turn has a run");

          harness.loseNextAdmission(threadId, loss);
          await client.approve(CALL_ID, decisions.first);
          expect(
            await harness.checkWebClient({
              client,
              expected: { refusal: loss === "preparing" },
              threadId,
            }),
          ).toEqual([]);
          expect(harness.executions).toEqual([]);
          expect(
            askedStates(await harness.readThreadMessages(threadId)),
          ).toEqual(["approval-requested"]);

          harness.script(threadId, [
            { finishReason: "stop", text: "Done.", type: "text" },
          ]);
          await client.approve(CALL_ID, decisions.second);
          await harness.expectSoundWebClient({ client, threadId });
          const ran = decisions.second ? ["NDA"] : [];
          const settled = decisions.second ? ["complete"] : ["error"];
          expect(harness.executions).toEqual(ran);
          expect(askedStates(client.messages())).toEqual(settled);

          // A page that still shows the card answers it once more, either way.
          for (const approved of [true, false]) {
            expect(
              await harness.sendUnchecked(
                harness.approveContext({
                  approved,
                  call: pendingApprovalCallOf(asked.parts),
                  interruptedRunId: askedRunId,
                  messageId: asked.id,
                  parts: asked.parts,
                  threadId,
                }),
              ),
            ).toMatchObject({ code: 400 });
          }
          expect(harness.executions).toEqual(ran);
          expect(
            askedStates(await harness.readThreadMessages(threadId)),
          ).toEqual(settled);
        } finally {
          client.dispose();
          await harness.close();
        }
      },
    );

    const question = "Which side?";
    const connectorSlug = "external";
    const target = { connectorSlug, type: "mcp-connector" } as const;
    const answerOf = (answer: string) => ({ answers: [{ answer, question }] });
    test.each([
      {
        first: answerOf("Buyer"),
        input: {
          analysis: "The draft depends on the side.",
          questions: [{ question, reason: "It decides the draft." }],
        },
        second: answerOf("Seller"),
        toolName: ASK_USER_TOOL_NAME,
      },
      {
        first: { connectorSlug, status: "declined" },
        input: { connectorSlug, purpose: "Find the lease" },
        second: { connectorSlug, status: "declined" },
        toolName: CONNECT_CONNECTOR_TOOL_NAME,
      },
      {
        first: { status: "declined", target },
        input: { kind: "token", purpose: "Read the lease", target },
        // The card keeps its receipt and sends that one again.
        second: { status: "declined", target },
        toolName: REQUEST_SECRET_TOOL_NAME,
      },
    ])(
      "asks for the answer to $toolName again",
      async ({ first, input, second, toolName }) => {
        const { client, harness, scopedDb, threadId } = await open();
        const { ids } = fixture;
        try {
          harness.script(threadId, [
            {
              arguments: JSON.stringify(input),
              toolCallId: CALL_ID,
              toolName,
              type: "tool-call",
            },
          ]);
          await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the lease");
          if (toolName === REQUEST_SECRET_TOOL_NAME) {
            await scopedDb(
              async (tx) =>
                await storeChatSecret({
                  connectorId: null,
                  decision: { status: "declined" },
                  organizationId: ids.orgA,
                  targetConnectionId: null,
                  targetSlug: connectorSlug,
                  targetUrl: "",
                  threadId,
                  toolCallId: CALL_ID,
                  tx,
                  userId: ids.userA1,
                }),
            );
          }

          harness.loseNextAdmission(threadId, loss);
          await client.runClientTool(CALL_ID, toolName, first);
          expect(
            await harness.checkWebClient({
              client,
              expected: { refusal: loss === "preparing" },
              threadId,
            }),
          ).toEqual([]);
          expect(askedStates(client.messages())).toEqual(["input-complete"]);

          harness.script(threadId, [
            { finishReason: "stop", text: "Done.", type: "text" },
          ]);
          await client.runClientTool(CALL_ID, toolName, second);
          await harness.expectSoundWebClient({ client, threadId });
          expect((await harness.lastAssistant(threadId)).parts).toContainEqual(
            expect.objectContaining({
              id: CALL_ID,
              output: second,
              state: "complete",
            }),
          );
        } finally {
          client.dispose();
          await harness.close();
        }
      },
    );
  },
);
