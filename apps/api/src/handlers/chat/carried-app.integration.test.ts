import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { CHAT_STEP_LEDGER_LIMITS } from "@stll/api-contract/chat-step-ledger";
import { SHOW_APP_TOOL_NAME } from "@stll/api-contract/stella-mcp-app";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestState } from "@stll/test-state";

import { member } from "@/api/db/auth-schema";
import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { CODE_MODE_EXECUTE_TOOL_NAME } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import * as statutes from "@/api/handlers/legislation/by-eli";
import * as provisionHistory from "@/api/handlers/legislation/provision-history";
import { status } from "@/api/http/status";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { provisionMiss } from "@/api/lib/legal-search/legal-answer-basis";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });

// An answer shows a read it ran before the member was asked for something.
// Answering starts another request, which shows the read as the first would.

const APPROVAL_CALL_ID = "call-approval";
const PROVISION = { anchor: "par_1729", eli: "/eli/cz/sb/2012/89" };

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  // Every app chat shows presents a public-law read.
  testState.setConfig("FEATURE_PUBLIC_LAW", true);
  fixture = await getRlsFixture();
});

afterEach(() => {
  mock.restore();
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

/** Answers from the public corpus in place of its database. The tool that
 *  reads a provision's history, and the one that shows it, stay their own. */
const answerHistoryReads = (
  canOpen: (read: number) => boolean = () => true,
) => {
  const reads: string[] = [];
  spyOn(statutes, "resolveStatuteWorkVersion").mockImplementation(
    async () =>
      await Promise.resolve({
        type: "expression",
        asOf: null,
        id: toSafeId<"legislationDocument">(Bun.randomUUIDv7()),
      }),
  );
  spyOn(provisionHistory, "readProvisionHistoryHandler").mockImplementation(
    async ({ anchor, documentId, query: { limit = 1 } }) => {
      reads.push(anchor);
      return await Promise.resolve(
        canOpen(reads.length)
          ? { items: [], limit, nextCursor: null }
          : status(
              404,
              provisionMiss(documentId, anchor, { type: "absent", gaps: [] }),
            ),
      );
    },
  );
  return reads;
};

const readCall = (provision: typeof PROVISION) => ({
  arguments: JSON.stringify({
    typescriptCode: `const found = await external_read_provision_history(${JSON.stringify(provision)});
return { appId: found.appId };`,
  }),
  toolCallId: "call-read",
  toolName: CODE_MODE_EXECUTE_TOOL_NAME,
});
const READ_CALL = readCall(PROVISION);

const APPROVAL_CALL = {
  arguments: approvalToolArguments("NDA"),
  toolCallId: APPROVAL_CALL_ID,
  toolName: APPROVAL_TOOL_NAME,
};

const showCall = (toolCallId: string, appId = "app_1") => ({
  arguments: JSON.stringify({ app_id: appId }),
  toolCallId,
  toolName: SHOW_APP_TOOL_NAME,
});

/** Turns the deployment's law library off; a local one always has it on. */
const closeLawLibrary = async () => {
  const giveBackMode = setRuntimeModeForTesting({ mode: RUNTIME_MODE.strict });
  testState.setConfig("FEATURE_PUBLIC_LAW", false);
  return await Promise.resolve(async () => {
    testState.setConfig("FEATURE_PUBLIC_LAW", true);
    giveBackMode();
    await Promise.resolve();
  });
};

/** What `toolCallId` answered, as the thread stores it. */
const storedCall = (
  messages: readonly { parts: readonly { type: string }[] }[],
  toolCallId: string,
) =>
  messages
    .flatMap(({ parts }) => parts)
    .find(
      (part) =>
        part.type === "tool-call" && "id" in part && part.id === toolCallId,
    );

const appsOf = (
  messages: readonly { parts: readonly { type: string }[] }[],
): unknown[] =>
  messages.flatMap(({ parts }) =>
    parts.flatMap((part) =>
      part.type === "ui-resource" && "toolCallId" in part
        ? [part.toolCallId]
        : [],
    ),
  );

const DONE = {
  finishReason: "stop",
  text: "Here they are.",
  type: "text",
} as const;

describe("a read an answer ran before it asked for approval", () => {
  test.each([{ approved: true }, { approved: false }])(
    "is shown by a call that waited with the approval: %p",
    async ({ approved }) => {
      answerHistoryReads();
      const { client, harness, threadId } = await open();
      try {
        harness.script(threadId, [
          { toolCalls: [READ_CALL], type: "step" },
          { toolCalls: [APPROVAL_CALL, showCall("call-show")], type: "step" },
        ]);
        await client.sendUserMessage(Bun.randomUUIDv7(), "Show the history");
        await harness.expectSoundWebClient({ client, threadId });
        expect(appsOf(client.messages())).toEqual([]);

        harness.script(threadId, [DONE]);
        await client.approve(APPROVAL_CALL_ID, approved);
        await harness.expectSoundWebClient({ client, threadId });
        expect(appsOf(client.messages())).toEqual(["call-show"]);
        expect(appsOf(await harness.readThreadMessages(threadId))).toEqual([
          "call-show",
        ]);
      } finally {
        client.dispose();
        await harness.close();
      }
    },
  );

  test("is not shown once the member cannot open it", async () => {
    // The turn's own read answers; the one that would be shown does not.
    const reads = answerHistoryReads((read) => read === 1);
    const { client, harness, threadId } = await open();
    try {
      harness.script(threadId, [
        { toolCalls: [READ_CALL], type: "step" },
        { toolCalls: [APPROVAL_CALL, showCall("call-show")], type: "step" },
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Show the history");
      await harness.expectSoundWebClient({ client, threadId });

      harness.script(threadId, [DONE]);
      await client.approve(APPROVAL_CALL_ID, true);
      await harness.expectSoundWebClient({ client, threadId });
      expect(reads).toHaveLength(2);
      expect(appsOf(client.messages())).toEqual([]);
      const stored = await harness.readThreadMessages(threadId);
      expect(appsOf(stored)).toEqual([]);
      expect(
        stored
          .flatMap(({ parts }) => parts)
          .find((part) => part.type === "tool-call" && part.id === "call-show"),
      ).toMatchObject({
        output: { error: expect.stringContaining("not found") },
      });
    } finally {
      client.dispose();
      await harness.close();
    }
  });

  test.each([
    {
      lost: "the law library, before the request that would show it",
      at: "between requests",
      take: closeLawLibrary,
      told: undefined,
    },
    {
      lost: "the law library, while that request runs",
      at: "in the request",
      take: closeLawLibrary,
      told: "not enabled",
    },
    {
      lost: "their membership, while that request runs",
      at: "in the request",
      take: async () => {
        const removed = await fixture.testDb
          .delete(member)
          .where(
            and(
              eq(member.organizationId, fixture.ids.orgA),
              eq(member.userId, fixture.ids.userA1),
            ),
          )
          .returning();
        expect(removed).toHaveLength(1);
        return async () => {
          await fixture.testDb.insert(member).values(removed);
        };
      },
      told: "no longer a member",
    },
  ])(
    "is not read again once the member lost $lost",
    async ({ at, take, told }) => {
      const reads = answerHistoryReads();
      const { client, harness, threadId } = await open();
      const lost: { giveBack?: () => Promise<void> } = {};
      const takeAccess = async () => {
        lost.giveBack = await take();
      };
      const between = at === "between requests";
      try {
        harness.script(threadId, [
          { toolCalls: [READ_CALL], type: "step" },
          {
            toolCalls: between
              ? [APPROVAL_CALL, showCall("call-show")]
              : [APPROVAL_CALL],
            type: "step",
          },
        ]);
        await client.sendUserMessage(Bun.randomUUIDv7(), "Show the history");
        await harness.expectSoundWebClient({ client, threadId });
        expect(reads).toHaveLength(1);

        if (between) {
          await takeAccess();
          harness.script(threadId, [DONE]);
        } else {
          harness.script(threadId, [
            {
              // The request has its tools by now; the call has not run.
              pause: { at: "before-tool-end", wait: takeAccess },
              toolCalls: [showCall("call-show")],
              type: "step",
            },
            DONE,
          ]);
        }
        await client.approve(APPROVAL_CALL_ID, true);
        expect(lost.giveBack).toBeDefined();
        expect(reads).toHaveLength(1);
        expect(appsOf(client.messages())).toEqual([]);
        const stored = await harness.readThreadMessages(threadId);
        expect(appsOf(stored)).toEqual([]);
        expect(storedCall(stored, "call-show")).toMatchObject({
          output: {
            error:
              told === undefined
                ? expect.any(String)
                : expect.stringContaining(told),
          },
        });
      } finally {
        await lost.giveBack?.();
        client.dispose();
        await harness.close();
      }
    },
  );

  test("is shown by its own request alone when its input is too long to keep", async () => {
    const reads = answerHistoryReads();
    // No input this read accepts reaches the limit, so the limit comes down.
    const limits: { appInputChars: number } = CHAT_STEP_LEDGER_LIMITS;
    testState
      .forConfig(limits)
      .setConfig("appInputChars", JSON.stringify(PROVISION).length - 1);
    const { client, harness, threadId } = await open();
    const long = readCall(PROVISION);
    try {
      harness.script(threadId, [
        {
          toolCalls: [long, { ...long, toolCallId: "call-read-second" }],
          type: "step",
        },
        { toolCalls: [showCall("call-show")], type: "step" },
        {
          toolCalls: [APPROVAL_CALL, showCall("call-show-late", "app_2")],
          type: "step",
        },
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Show the history");
      await harness.expectSoundWebClient({ client, threadId });
      expect(appsOf(client.messages())).toEqual(["call-show"]);

      harness.script(threadId, [DONE]);
      await client.approve(APPROVAL_CALL_ID, true);
      await harness.expectSoundWebClient({ client, threadId });
      expect(reads).toHaveLength(2);
      const stored = await harness.readThreadMessages(threadId);
      expect(appsOf(stored)).toEqual(["call-show"]);
      expect(storedCall(stored, "call-show-late")).toMatchObject({
        output: { error: expect.stringContaining("can no longer be shown") },
      });
      // The step still says what it looked up.
      expect(storedCall(stored, "call-read")).toMatchObject({
        output: { stepLedger: { calls: [{ tool: "read_provision_history" }] } },
      });
    } finally {
      client.dispose();
      await harness.close();
    }
  });

  test("is shown once, and a read made after it takes its own id", async () => {
    const reads = answerHistoryReads();
    const { client, harness, threadId } = await open();
    try {
      harness.script(threadId, [
        { toolCalls: [READ_CALL], type: "step" },
        { toolCalls: [showCall("call-show-first")], type: "step" },
        { toolCalls: [APPROVAL_CALL], type: "step" },
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Show the history");
      await harness.expectSoundWebClient({ client, threadId });
      expect(appsOf(client.messages())).toEqual(["call-show-first"]);

      harness.script(threadId, [
        {
          toolCalls: [
            showCall("call-show-again"),
            { ...READ_CALL, toolCallId: "call-read-next" },
          ],
          type: "step",
        },
        { toolCalls: [showCall("call-show-next", "app_2")], type: "step" },
        DONE,
      ]);
      await client.approve(APPROVAL_CALL_ID, true);
      await harness.expectSoundWebClient({ client, threadId });
      const shown = ["call-show-first", "call-show-next"];
      expect(appsOf(client.messages())).toEqual(shown);
      expect(appsOf(await harness.readThreadMessages(threadId))).toEqual(shown);
      // The two scripts' reads; neither showing ran one again.
      expect(reads).toHaveLength(2);
    } finally {
      client.dispose();
      await harness.close();
    }
  });

  test("is shown by a call the answer makes once it goes on", async () => {
    answerHistoryReads();
    const { client, harness, threadId } = await open();
    try {
      harness.script(threadId, [
        { toolCalls: [READ_CALL], type: "step" },
        { toolCalls: [APPROVAL_CALL], type: "step" },
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Show the history");
      await harness.expectSoundWebClient({ client, threadId });

      harness.script(threadId, [
        { toolCalls: [showCall("call-show")], type: "step" },
        DONE,
      ]);
      await client.approve(APPROVAL_CALL_ID, true);
      await harness.expectSoundWebClient({ client, threadId });
      expect(appsOf(client.messages())).toEqual(["call-show"]);
    } finally {
      client.dispose();
      await harness.close();
    }
  });

  test("is shown at once when nothing waits", async () => {
    answerHistoryReads();
    const { client, harness, threadId } = await open();
    try {
      harness.script(threadId, [
        { toolCalls: [READ_CALL], type: "step" },
        { toolCalls: [showCall("call-show")], type: "step" },
        DONE,
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Show the history");
      await harness.expectSoundWebClient({ client, threadId });
      expect(appsOf(client.messages())).toEqual(["call-show"]);
    } finally {
      client.dispose();
      await harness.close();
    }
  });
});
