import { DISCOVERY_TOOL_NAME, toolDefinition } from "@tanstack/ai";
import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  BROWSE_WEB_TOOL_NAME,
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_CONTROL_TARGET_METADATA,
  BROWSER_CONTROL_TOOL_NAME,
  BROWSER_EXTENSION_STATUS,
} from "@stll/api-contract/browser-control";
import type { BrowserControlCommand } from "@stll/api-contract/browser-control";
import { CHAT_RUN_TARGET_KIND } from "@stll/api-contract/chat-run-target";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatMessages, chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { chatMessageContentFromMessage } from "@/api/handlers/chat/chat-message-parts";
import {
  closeRefusedCall,
  REFUSED_CALL_ERROR,
} from "@/api/handlers/chat/chat-turn-settlement";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
} from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { CHAT_ORACLE } from "@/api/tests/helpers/chat-oracles";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { partsAtAnyDepth } from "@/api/tests/helpers/chat-thread-invariants";
import type { WebChatClient } from "@/api/tests/helpers/chat-web-client";
import { connectWebExtension } from "@/api/tests/helpers/chat-web-extension";
import { pageResult } from "@/api/tests/helpers/subagent-part-fixtures";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

// A model's calls are not only the turn's registry tools: it hands a task to
// the browsing sub-agent, and it finds connector tools through the runtime's
// discovery tool. Their calls are stored like any other, so the page a member
// watches and the one they reopen show the same call, and the next turn reads
// what it answered. The harness compares both pages after every step.

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

type HarnessSources = NonNullable<
  Parameters<typeof createApprovalHarness>[0]["sources"]
>;

const withChat = async (
  run: (chat: {
    harness: ChatHarness;
    threadId: SafeId<"chatThread">;
    /** From now on the member writes from a device without the extension. */
    leaveBrowser: () => void;
  }) => Promise<void>,
  sources: HarnessSources = {},
) => {
  let status: (typeof BROWSER_EXTENSION_STATUS)[keyof typeof BROWSER_EXTENSION_STATUS] =
    BROWSER_EXTENSION_STATUS.connected;
  const harness = createApprovalHarness({
    browserExtension: () => ({
      protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
      status,
    }),
    model: installScriptedProvider({ testState }),
    ids,
    safeDb,
    scopedDb,
    sources,
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  try {
    await run({
      harness,
      leaveBrowser: () => {
        status = BROWSER_EXTENSION_STATUS.unsupportedDevice;
      },
      threadId,
    });
  } finally {
    await harness.close();
  }
};

const consulted = (modelId: string) =>
  ({ kind: "cloud", modelId, provider: "openai" }) as const;

const BROWSE_CALL = "call-browse";
const STEP_CALL = "call-browser-step";
const FEE = "The filing fee is 2 000 CZK.";

const answerOf = (text: string): ScriptedTurn => ({
  finishReason: "stop",
  text,
  type: "text",
});

const BROWSE: ScriptedTurn = {
  arguments: JSON.stringify({ task: "Find the filing fee and send the form" }),
  toolCallId: BROWSE_CALL,
  toolName: BROWSE_WEB_TOOL_NAME,
  type: "tool-call",
};

const ABSENT = { type: BROWSER_CONTROL_TARGET_METADATA.absent } as const;
const CLICK_COMMAND = {
  action: "click",
  page: { revision: "revision-1", url: "https://example.com/" },
  target: {
    context: ABSENT,
    href: ABSENT,
    name: "Submit",
    ref: "e:0:0.1",
    role: "button",
  },
} as const satisfies BrowserControlCommand;
const clickAs = (toolCallId: string): ScriptedTurn => ({
  arguments: JSON.stringify(CLICK_COMMAND),
  toolCallId,
  toolName: BROWSER_CONTROL_TOOL_NAME,
  type: "tool-call",
});

/** The call by that id as `messages` show it, a sub-agent's calls included. */
const callIn = (messages: WebChatClient["messages"], toolCallId: string) =>
  messages()
    .flatMap(({ parts }) => partsAtAnyDepth(parts))
    .flatMap((part) =>
      part.type === "tool-call" && part.id === toolCallId
        ? [
            {
              approved: "approval" in part ? part.approval.approved : undefined,
              output: part.output,
              state: part.state,
            },
          ]
        : [],
    );

/**
 * Fails unless the page and the reopened thread agree, as
 * `expectSoundWebClient` does. In these conversations the turn's tools or its
 * stored row change between two requests, so the later one does not repeat
 * the earlier one's start.
 */
const expectSoundWithOtherRequests = async (
  harness: ChatHarness,
  page: { client: WebChatClient; threadId: SafeId<"chatThread"> },
) => {
  const violations = await harness.checkWebClient(page);
  expect(
    violations.filter(
      ({ oracle }) => oracle !== CHAT_ORACLE.providerPrefixStable,
    ),
  ).toEqual([]);
};

/** Answers the step the turn waits on, in a request of its own. */
const answerStep = async (
  harness: ChatHarness,
  threadId: SafeId<"chatThread">,
  payload: unknown,
) => {
  const { id, metadata, parts } = await harness.lastAssistant(threadId);
  const paused =
    metadata?.resumeSnapshot ?? panic("The turn waits for no answer");
  const interrupt =
    paused.pendingInterrupts?.at(0) ?? panic("The turn waits for no answer");
  expect(
    await harness.send(
      harness.sendContext({
        message: { id, parts, role: "assistant" },
        resume: {
          interruptedRunId: paused.resumeState.runId,
          items: [{ interruptId: interrupt.id, payload, status: "resolved" }],
        },
        runId: `run-${Bun.randomUUIDv7()}`,
        threadId,
      }),
    ),
  ).toEqual({ status: "streamed" });
  return (await harness.lastAssistant(threadId)).metadata?.turnOutcome;
};

/** Asks a question the turn hands to its browsing assistant, which then waits
 *  for the member to allow a click. */
const askUntilStep = async (
  harness: ChatHarness,
  threadId: SafeId<"chatThread">,
  approvals: DesktopRunnerApprovalMode = "ask",
) => {
  const client = await harness.openWebClient(threadId, {
    context: {
      getActiveSkill: () => undefined,
      getRunTarget: () => ({ approvals, kind: CHAT_RUN_TARGET_KIND.cloud }),
    },
  });
  harness.script(threadId, [BROWSE]);
  harness.scriptBrowsing(threadId, [clickAs(STEP_CALL)]);
  await client.sendUserMessage(Bun.randomUUIDv7(), "What is the fee?");
  await harness.expectSoundWebClient({ client, threadId });
  return client;
};

/** Lets the browsing assistant finish: the member allows the click and the
 *  page answers it, or the member declines it. */
const finishBrowsing = async (
  harness: ChatHarness,
  threadId: SafeId<"chatThread">,
  approved: boolean,
) => {
  if (approved) {
    // The step is allowed, not done: the turn now waits for the page.
    expect(await answerStep(harness, threadId, { approved })).toEqual({
      interaction: { toolCallId: STEP_CALL, type: "client-tool" },
      type: "awaiting-user",
    });
  }
  harness.scriptBrowsing(threadId, [answerOf(FEE)]);
  harness.script(threadId, [answerOf("The court asks for a fee.")]);
  expect(
    await answerStep(
      harness,
      threadId,
      approved ? pageResult("poplatky") : { approved },
    ),
  ).toEqual({ type: "completed" });
};

describe("a turn that browses", () => {
  test.each([{ approved: true }, { approved: false }])(
    "keeps its call through the member's answer, and the next turn reads what it found (approved: $approved)",
    async ({ approved }) => {
      await withChat(async ({ harness, threadId }) => {
        const asked = await askUntilStep(harness, threadId);
        expect(callIn(asked.messages, BROWSE_CALL)).toEqual([
          { approved: undefined, output: undefined, state: "input-complete" },
        ]);
        asked.dispose();

        await finishBrowsing(harness, threadId, approved);
        const page = await harness.openWebClient(threadId);
        const [call] = callIn(page.messages, BROWSE_CALL);
        expect(call?.state).toBe("complete");
        expect(JSON.stringify(call?.output)).toContain(FEE);
        // The step stays on the run's card, with the answer it got.
        expect(callIn(page.messages, STEP_CALL)).toMatchObject([
          { approved, state: approved ? "complete" : "error" },
        ]);

        harness.script(threadId, [answerOf("As I said, it is 2 000 CZK.")]);
        await page.sendUserMessage(Bun.randomUUIDv7(), "How much exactly?");
        await harness.expectSoundWebClient({ client: page, threadId });
        expect(harness.promptsOf(threadId).at(-1)?.join("\n")).toContain(FEE);
        page.dispose();
      });
    },
  );

  // Threads hold browsing calls that were closed with this error while their
  // step still waited, and after they had finished.
  test.each(["waiting", "finished"] as const)(
    "goes on in a chat whose stored browsing call is closed as an error (step %s)",
    async (step) => {
      await withChat(async ({ harness, threadId }) => {
        (await askUntilStep(harness, threadId)).dispose();
        if (step === "finished") {
          await finishBrowsing(harness, threadId, true);
        }
        const answer = await harness.lastAssistant(threadId);
        await testDb
          .update(chatMessages)
          .set({
            content: chatMessageContentFromMessage({
              ...answer,
              parts: closeRefusedCall(answer.parts, BROWSE_CALL),
            }),
          })
          .where(eq(chatMessages.id, answer.id));
        if (step === "waiting") {
          // The model already has the call's error as its result, so it
          // answers from that and the browsing does not go on.
          harness.script(threadId, [answerOf("I could not send the form.")]);
          expect(
            await answerStep(harness, threadId, { approved: true }),
          ).toEqual({
            type: "completed",
          });
        }

        const page = await harness.openWebClient(threadId);
        expect(callIn(page.messages, BROWSE_CALL).at(0)?.state).toBe("error");
        harness.script(threadId, [answerOf("It is 2 000 CZK.")]);
        await page.sendUserMessage(Bun.randomUUIDv7(), "How much exactly?");
        await expectSoundWithOtherRequests(harness, {
          client: page,
          threadId,
        });
        expect(harness.promptsOf(threadId).at(-1)?.join("\n")).toContain(
          REFUSED_CALL_ERROR,
        );
        page.dispose();
      });
    },
  );

  test("keeps what it read when the answer goes on from a device without the extension", async () => {
    await withChat(async ({ harness, leaveBrowser, threadId }) => {
      const client = await harness.openWebClient(threadId);
      harness.scriptBrowsing(threadId, [answerOf(FEE)]);
      harness.script(threadId, [
        BROWSE,
        {
          arguments: approvalToolArguments("draft"),
          toolCallId: "call-draft",
          toolName: APPROVAL_TOOL_NAME,
          type: "tool-call",
        },
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Drop the old draft");
      await harness.expectSoundWebClient({ client, threadId });

      leaveBrowser();
      harness.script(threadId, [answerOf("Deleted.")]);
      await client.approve("call-draft", true);
      await expectSoundWithOtherRequests(harness, { client, threadId });
      const [call] = callIn(client.messages, BROWSE_CALL);
      expect(JSON.stringify(call?.output)).toContain(FEE);
      client.dispose();
    });
  });
});

// Its models answer without calling anything, so what a consult offers is
// empty although the chat's other turns browse.
test("a consult is offered no tool, and the next turn is", async () => {
  await withChat(async ({ harness, threadId }) => {
    harness.script(threadId, [answerOf("Both read the fee the same way.")]);
    expect(
      await harness.send(
        harness.sendContext({
          consult: {
            workers: [consulted("gpt-6-luna"), consulted("gpt-5.4-mini")],
          },
          message: {
            id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            parts: [{ content: "What is the fee?", type: "text" }],
            role: "user",
          },
          runId: `run-${Bun.randomUUIDv7()}`,
          threadId,
        }),
      ),
    ).toEqual({ status: "streamed" });

    const client = await harness.openWebClient(threadId);
    await expectSoundWithOtherRequests(harness, { client, threadId });
    harness.scriptBrowsing(threadId, [answerOf(FEE)]);
    harness.script(threadId, [BROWSE, answerOf("It is 2 000 CZK.")]);
    await client.sendUserMessage(Bun.randomUUIDv7(), "Look it up");
    await expectSoundWithOtherRequests(harness, { client, threadId });
    client.dispose();
  });
});

/** Runs `run` on a page whose browser has the extension: every command it
 *  gets reads the page it leaves. */
const withExtension = async (
  run: (commands: readonly BrowserControlCommand[]) => Promise<void>,
) => {
  let reads = 0;
  const { commands, disconnect } = await connectWebExtension(() => {
    reads += 1;
    return pageResult(`poplatky-${reads}`);
  });
  try {
    await run(commands);
  } finally {
    disconnect();
  }
};

describe("a browser step on the page that shows it", () => {
  // The card asks the member, or answers by the level itself; either answer
  // goes the same way. Plan lets the step through to the page, which says
  // that it does not run it.
  test.each([
    { approvals: "ask", approved: true, runs: true },
    { approvals: "ask", approved: false, runs: false },
    { approvals: "auto", approved: true, runs: true },
    { approvals: "plan", approved: true, runs: false },
  ] as const)(
    "is answered there ($approvals, approved: $approved)",
    async ({ approvals, approved, runs }) => {
      await withExtension(async (commands) => {
        await withChat(async ({ harness, threadId }) => {
          const page = await askUntilStep(harness, threadId, approvals);
          harness.scriptBrowsing(threadId, [answerOf(FEE)]);
          harness.script(threadId, [answerOf("The court asks for a fee.")]);
          await page.approve(STEP_CALL, approved);

          await harness.expectSoundWebClient({ client: page, threadId });
          expect(commands).toEqual(runs ? [CLICK_COMMAND] : []);
          expect(callIn(page.messages, STEP_CALL)).toMatchObject([
            { approved, state: approved ? "complete" : "error" },
          ]);
          const { metadata } = await harness.lastAssistant(threadId);
          expect(metadata?.turnOutcome).toEqual({ type: "completed" });
          page.dispose();
        });
      });
    },
  );
});

test("a chat whose earlier page read is stored shortened opens, goes on and is answered", async () => {
  await withExtension(async (commands) => {
    await withChat(async ({ harness, threadId }) => {
      const page = await askUntilStep(harness, threadId);
      harness.scriptBrowsing(threadId, [clickAs("call-second-step")]);
      await page.approve(STEP_CALL, true);
      harness.scriptBrowsing(threadId, [answerOf(FEE)]);
      harness.script(threadId, [answerOf("The court asks for a fee.")]);
      await page.approve("call-second-step", true);
      await harness.expectSoundWebClient({ client: page, threadId });
      page.dispose();

      const { parts } = await harness.lastAssistant(threadId);
      const outputs = partsAtAnyDepth(parts).flatMap((part): unknown[] =>
        part.type === "tool-call" && part.name === BROWSER_CONTROL_TOOL_NAME
          ? [part.output]
          : [],
      );
      // The run returned its answer, so no page read stays whole.
      expect(outputs).toMatchObject([
        { status: "superseded" },
        { status: "superseded" },
      ]);

      const reopened = await harness.openWebClient(threadId);
      harness.script(threadId, [
        { ...BROWSE, toolCallId: "call-browse-again" },
      ]);
      harness.scriptBrowsing(threadId, [clickAs("call-third-step")]);
      await reopened.sendUserMessage(Bun.randomUUIDv7(), "And the deadline?");
      harness.scriptBrowsing(threadId, [answerOf("It is 15 days.")]);
      harness.script(threadId, [answerOf("You have 15 days.")]);
      await reopened.approve("call-third-step", true);
      await harness.expectSoundWebClient({ client: reopened, threadId });
      expect(commands).toHaveLength(3);
      const { metadata } = await harness.lastAssistant(threadId);
      expect(metadata?.turnOutcome).toEqual({ type: "completed" });
      reopened.dispose();
    });
  });
});

const ARCHIVE_TOOL_NAME = "mcp__external__archive";

test("a connector tool found through discovery stays found in the next turn", async () => {
  await withChat(
    async ({ harness, threadId }) => {
      const client = await harness.openWebClient(threadId);
      harness.script(threadId, [
        {
          arguments: JSON.stringify({ toolNames: [ARCHIVE_TOOL_NAME] }),
          toolCallId: "call-discover",
          toolName: DISCOVERY_TOOL_NAME,
          type: "tool-call",
        },
        answerOf("I can archive drafts."),
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Can you archive?");
      await expectSoundWithOtherRequests(harness, { client, threadId });

      // The tool is offered at once: its call needs no second discovery.
      harness.script(threadId, [
        {
          arguments: JSON.stringify({ name: "Smlouva o dílo" }),
          toolCallId: "call-archive",
          toolName: ARCHIVE_TOOL_NAME,
          type: "tool-call",
        },
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Then archive it");
      harness.script(threadId, [answerOf("Archived.")]);
      await client.approve("call-archive", true);
      await expectSoundWithOtherRequests(harness, { client, threadId });
      expect(callIn(client.messages, "call-archive")).toEqual([
        {
          approved: true,
          output: { archived: "Smlouva o dílo" },
          state: "complete",
        },
      ]);
      client.dispose();
    },
    {
      lazyExternalTools: {
        [ARCHIVE_TOOL_NAME]: {
          ...toolDefinition({
            name: ARCHIVE_TOOL_NAME,
            description: "Archive a draft by name.",
            inputSchema: toTanStackToolSchema(v.object({ name: v.string() })),
          }).server(
            async ({ name }) => await Promise.resolve({ archived: name }),
          ),
          lazy: true,
        },
      },
    },
  );
});
