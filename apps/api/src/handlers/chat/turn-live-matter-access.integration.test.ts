import type { AnyTextAdapter } from "@tanstack/ai";
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import { member } from "@/api/db/auth-schema";
import {
  chatThreads,
  chatToolGrants,
  chatTurns,
  entities,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import { CREATE_MATTER_DOCUMENT_TOOL_NAME } from "@/api/handlers/chat/tools/create-workspace-document-tools";
import { CODE_MODE_EXECUTE_TOOL_NAME } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { SPAWN_SUBAGENTS_TOOL_NAME } from "@/api/handlers/chat/tools/spawn-subagents-tool";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  createApprovalHarness,
  pendingApprovalCallOf,
  PLAIN_TOOL_ARGUMENTS,
  PLAIN_TOOL_NAME,
} from "@/api/tests/helpers/chat-approval-harness";
import { createScriptedTextAdapter } from "@/api/tests/helpers/chat-round-trip";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { currentExecutionContextFrom } from "@/api/tests/helpers/current-execution-context";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Whole sends in a matter's chat, on the handles a request opens: the matter
// is among their validated matters for as long as the turn runs.

// timeout: each test drives whole chat turns on a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });

let testDb: TestDatabase;
let ids: TestIds;
let s3: FakeS3;
const threadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

beforeEach(() => {
  s3 = startFakeS3();
});

afterEach(async () => {
  s3.stop();
  await testDb
    .insert(member)
    .values({
      createdAt: new Date("2026-01-05T09:00:00.000Z"),
      id: ids.memberA1org,
      organizationId: ids.orgA,
      role: "member",
      userId: ids.userA1,
    })
    .onConflictDoNothing();
  await testDb
    .insert(workspaceMembers)
    .values([
      { id: ids.memberA1wsA1, userId: ids.userA1, workspaceId: ids.wsA1 },
      { id: ids.memberA1wsA2, userId: ids.userA1, workspaceId: ids.wsA2 },
    ])
    .onConflictDoNothing();
});

afterAll(async () => {
  await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  await releaseRlsFixture();
});

const endMembership = async () => {
  await testDb
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, ids.wsA1),
        eq(workspaceMembers.userId, ids.userA1),
      ),
    );
};

type HarnessOptions = Parameters<typeof createApprovalHarness>[0];

const openMatterChat = async ({
  model = installScriptedProvider({ testState }),
  // The sender can use a second matter, which the chat leaves out.
  sources = { contextMatterIds: [ids.wsA1] },
  threadId = createSafeId<"chatThread">(),
  workspaceId = ids.wsA1,
  ...options
}: Partial<HarnessOptions> & { threadId?: SafeId<"chatThread"> } = {}) => {
  const database = markRlsDatabase(executeRowsDatabase(testDb));
  const identity = {
    organizationId: ids.orgA,
    serverValidatedWorkspaceIds: [workspaceId],
    userId: ids.userA1,
  };
  threadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Drafting",
    userId: ids.userA1,
    workspaceId,
  });
  const harness = createApprovalHarness({
    ids,
    model,
    safeDb: createMembershipSafeDb(database, identity),
    scopedDb: createMembershipScopedDb(database, identity),
    sources,
    testDb,
    workspaceId,
    ...options,
  });
  return { harness, threadId };
};

type Chat = Awaited<ReturnType<typeof openMatterChat>>;

const ask = async ({ harness, threadId }: Chat, text: string) => {
  const runId = `run-${Bun.randomUUIDv7()}`;
  expect(
    await harness.send(
      harness.sendContext({ message: question(text), runId, threadId }),
    ),
  ).toEqual({ status: "streamed" });
  return runId;
};

/** What a finished call of the chat's last answer handed the model. */
const outputOf = async (
  { harness, threadId }: Chat,
  toolCallId: string,
): Promise<string> => {
  const call = (await harness.lastAssistant(threadId)).parts
    .filter((part) => part.type === "tool-call")
    .find(({ id }) => id === toolCallId);
  return JSON.stringify(
    call?.output ?? panic(`The answer has no finished call ${toolCallId}`),
  );
};

/** A standing approval: the call runs without a card. */
const grantInChat = async (threadId: SafeId<"chatThread">, toolName: string) =>
  await testDb.insert(chatToolGrants).values({
    chatThreadId: threadId,
    organizationId: ids.orgA,
    scope: "conversation",
    toolName,
    userId: ids.userA1,
  });

const question = (text: string) => ({
  id: createSafeId<"chatMessage">(),
  parts: [{ content: text, type: "text" as const }],
  role: "user" as const,
});

const saveCall = (title: string) => ({
  arguments: JSON.stringify({ markdown: "The text.", title }),
  toolCallId: `call-${title}`,
  toolName: CREATE_MATTER_DOCUMENT_TOOL_NAME,
});

const SAVE_TASK_TOOL_NAME = "save_task";

/**
 * A write of the registry shared with outside clients. `mat_1` names the
 * matter once a script of the turn has listed it.
 */
const taskCall = (name: string) => ({
  arguments: JSON.stringify({ matter_id: "mat_1", name }),
  toolCallId: `call-${name}`,
  toolName: SAVE_TASK_TOOL_NAME,
});

const scriptCall = (toolCallId: string, typescriptCode: string) => ({
  arguments: JSON.stringify({ typescriptCode }),
  toolCallId,
  toolName: CODE_MODE_EXECUTE_TOOL_NAME,
});

/** The matters a script finds, and what the first of them holds. */
const READ_MATTER_SCRIPT = `const { matters } = await external_list_matters({});
const names = matters.map(({ name }) => name);
const [matter] = matters;
return { names, documents: matter === undefined ? null : await external_list_documents({ matter_id: matter.id }) };`;

/** The same matter read twice in one script. */
const READ_TWICE_SCRIPT = `const { matters } = await external_list_matters({});
const matter_id = matters[0].id;
const first = await external_list_documents({ matter_id });
const second = await external_list_documents({ matter_id }).catch(() => "refused");
return { first, second };`;

const documentNames = async () =>
  (
    await testDb
      .select({ name: entities.name })
      .from(entities)
      .where(eq(entities.workspaceId, ids.wsA1))
  ).map(({ name }) => name);

const turnStatuses = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({ status: chatTurns.status })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, threadId))
  ).map(({ status }) => status);

describe("a chat turn whose sender leaves the matter while it runs", () => {
  test("keeps the answer written before, saves nothing after, and settles", async () => {
    const { harness, threadId } = await openMatterChat();
    await grantInChat(threadId, CREATE_MATTER_DOCUMENT_TOOL_NAME);
    try {
      harness.script(threadId, [
        {
          text: "I look for a template first.",
          toolCalls: [
            {
              arguments: PLAIN_TOOL_ARGUMENTS,
              toolCallId: "call-before",
              toolName: PLAIN_TOOL_NAME,
            },
          ],
          type: "step",
        },
        {
          pause: { at: "before-tool-end", wait: endMembership },
          toolCalls: [saveCall("Later draft")],
          type: "step",
        },
        { finishReason: "stop", text: "Not saved.", type: "text" },
      ]);
      expect(
        await harness.send(
          harness.sendContext({
            message: question("Draft a letter"),
            runId: `run-${Bun.randomUUIDv7()}`,
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });

      expect(await documentNames()).not.toContain("Later draft.docx");
      const { parts } = await harness.lastAssistant(threadId);
      expect(parts).toContainEqual(
        expect.objectContaining({
          content: "I look for a template first.",
          type: "text",
        }),
      );
      expect(parts).toContainEqual(
        expect.objectContaining({ id: "call-before", state: "complete" }),
      );
      // The model was handed the refusal and answered it.
      expect(parts).toContainEqual(
        expect.objectContaining({ content: "Not saved.", type: "text" }),
      );
      expect(await turnStatuses(threadId)).toEqual(["completed"]);
    } finally {
      await harness.close();
    }
  });

  // real-time: the turn ends at a beat of its own run, 5 seconds apart.
  test("ends as their own stop once they left the organization, with what was written", async () => {
    const { harness, threadId } = await openMatterChat();
    await grantInChat(threadId, CREATE_MATTER_DOCUMENT_TOOL_NAME);
    try {
      harness.script(threadId, [
        {
          pause: {
            at: "before-tool-end",
            wait: async () => {
              await testDb.delete(member).where(eq(member.id, ids.memberA1org));
            },
          },
          quietUntilAborted: "before-tool-end",
          text: "I draft the letter.",
          toolCalls: [saveCall("Later draft")],
          type: "step",
        },
      ]);
      expect(
        await harness.send(
          harness.sendContext({
            message: question("Draft a letter"),
            runId: `run-${Bun.randomUUIDv7()}`,
            threadId,
          }),
          { ended: "stopped" },
        ),
      ).toEqual({ status: "streamed" });

      expect(
        await testDb
          .select({
            reason: chatTurns.cancellationReason,
            status: chatTurns.status,
          })
          .from(chatTurns)
          .where(eq(chatTurns.threadId, threadId)),
      ).toEqual([{ reason: "user-stop", status: "cancelled" }]);
      expect((await harness.lastAssistant(threadId)).parts).toContainEqual(
        expect.objectContaining({
          content: "I draft the letter.",
          type: "text",
        }),
      );
      expect(await documentNames()).not.toContain("Later draft.docx");
    } finally {
      await harness.close();
    }
  });

  test("reads nothing of it in a script and keeps its other chosen matter", async () => {
    // Usable by the sender, but not one of the chat's matters.
    const unchosen = createSafeId<"workspace">();
    await testDb.insert(workspaces).values({
      clientId: ids.contactA,
      id: unchosen,
      name: "Not chosen",
      organizationId: ids.orgA,
      reference: `REF-${unchosen}`,
    });
    await testDb.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      userId: ids.userA1,
      workspaceId: unchosen,
    });
    const chat = await openMatterChat({
      sources: { contextMatterIds: [ids.wsA1, ids.wsA2] },
      usableMatterIds: [ids.wsA1, ids.wsA2, unchosen],
      workspaceId: ids.wsA2,
    });
    try {
      chat.harness.script(chat.threadId, [
        {
          pause: { at: "before-tool-end", wait: endMembership },
          toolCalls: [scriptCall("read-after", READ_MATTER_SCRIPT)],
          type: "step",
        },
        { finishReason: "stop", text: "Read.", type: "text" },
      ]);
      await ask(chat, "What is in my matters?");

      const after = await outputOf(chat, "read-after");
      expect(after).not.toContain("WS A1");
      expect(after).not.toContain("entityA1");
      expect(after).toContain("WS A2");
      expect(after).toContain("entityA2");
      expect(after).not.toContain("Not chosen");
    } finally {
      await chat.harness.close();
      await testDb.delete(workspaces).where(eq(workspaces.id, unchosen));
    }
  });

  test("closes its chat to them once the chat holds what it read of a chosen matter", async () => {
    const model = installScriptedProvider({ testState });
    const chat = await openMatterChat({
      model,
      sources: { contextMatterIds: [ids.wsA1, ids.wsA2] },
      workspaceId: ids.wsA2,
    });
    try {
      chat.harness.script(chat.threadId, [
        {
          toolCalls: [scriptCall("read-before", READ_MATTER_SCRIPT)],
          type: "step",
        },
        {
          pause: { at: "before-tool-end", wait: endMembership },
          toolCalls: [scriptCall("read-after", READ_MATTER_SCRIPT)],
          type: "step",
        },
        { finishReason: "stop", text: "Read.", type: "text" },
      ]);
      // The sender's own run can no longer write the chat.
      expect(
        await rejectionOf(ask(chat, "What is in my matters?")),
      ).toMatchObject({
        message: expect.stringContaining("chat.persisted.turn-settles"),
      });
      const handedOver = model.handedOverTo(chat.threadId);
      expect(handedOver.at(1)).toContain("WS A1");
      // Its second read ends the turn: no model is asked again.
      expect(handedOver).toHaveLength(2);

      expect(
        await createMembershipSafeDb(
          markRlsDatabase(executeRowsDatabase(testDb)),
          {
            organizationId: ids.orgA,
            serverValidatedWorkspaceIds: [ids.wsA2],
            userId: ids.userA1,
          },
        )(
          async (tx) =>
            await tx
              .select({ id: chatThreads.id })
              .from(chatThreads)
              .where(eq(chatThreads.id, chat.threadId)),
        ),
      ).toEqual(Result.ok([]));

      await testDb
        .update(chatTurns)
        .set({
          leaseExpiresAt: sql`${chatTurns.createdAt} + interval '1 millisecond'`,
        })
        .where(eq(chatTurns.threadId, chat.threadId));
      await chat.harness.reapOwnerlessTurns();
      expect(await turnStatuses(chat.threadId)).toEqual(["interrupted"]);
    } finally {
      await chat.harness.close();
    }
  });

  test("reads nothing more of it later in the same script", async () => {
    const current = currentExecutionContextFrom(testDb);
    let accessReads = 0;
    const chat = await openMatterChat({
      resolveCurrentExecutionContext: async (lookup) => {
        accessReads += 1;
        // The script lists the matters, then reads the one twice.
        if (accessReads === 3) {
          await endMembership();
        }
        return await current(lookup);
      },
    });
    try {
      chat.harness.script(chat.threadId, [
        {
          toolCalls: [scriptCall("read-twice", READ_TWICE_SCRIPT)],
          type: "step",
        },
        { finishReason: "stop", text: "Read.", type: "text" },
      ]);
      await ask(chat, "Read the matter twice");

      const output = await outputOf(chat, "read-twice");
      expect(accessReads).toBe(3);
      expect(output).toContain('"name":"entityA1"');
      expect(output).toContain('"second":"refused"');
    } finally {
      await chat.harness.close();
    }
  });

  test("lets its subagent read nothing more of it", async () => {
    testState.setConfig("USAGE_ENFORCEMENT_ENABLED", false);
    const turn = createScriptedTextAdapter([
      {
        arguments: JSON.stringify({
          subagents: [{ task: "Read the matter.", title: "Read" }],
        }),
        toolCallId: "delegate",
        toolName: SPAWN_SUBAGENTS_TOOL_NAME,
        type: "tool-call",
      },
      { finishReason: "stop", text: "Delegated.", type: "text" },
    ]);
    const subagent = createScriptedTextAdapter([
      {
        toolCalls: [scriptCall("read-before", READ_MATTER_SCRIPT)],
        type: "step",
      },
      {
        pause: { at: "before-tool-end", wait: endMembership },
        toolCalls: [scriptCall("read-after", READ_MATTER_SCRIPT)],
        type: "step",
      },
      { finishReason: "stop", text: "Read.", type: "text" },
    ]);
    const handed: string[] = [];
    const threadId = createSafeId<"chatThread">();
    const adapter: AnyTextAdapter = {
      ...turn,
      async *chatStream(options) {
        // A subagent's run has a thread of its own.
        if (options.threadId === threadId) {
          yield* turn.chatStream(options);
          return;
        }
        handed.push(JSON.stringify(options.messages));
        yield* subagent.chatStream(options);
      },
    };
    const chat = await openMatterChat({
      model: installScriptedProvider({
        testState,
        textAdapterFactory: () => adapter,
      }),
      threadId,
    });
    try {
      await ask(chat, "Delegate the reading");

      expect(await outputOf(chat, "delegate")).toContain("completed");
      expect(handed).toHaveLength(3);
      const timesNamed = handed.map(
        (messages) => messages.split("entityA1").length - 1,
      );
      expect(timesNamed[1]).toBeGreaterThan(0);
      // The second script named the document no further time.
      expect(timesNamed[2]).toBe(timesNamed[1]);
    } finally {
      await chat.harness.close();
    }
  });

  test.each([
    {
      asked: saveCall("Waiting draft"),
      refusal: "Matter not found or not accessible",
      stored: "Waiting draft.docx",
    },
    {
      asked: taskCall("Waiting task"),
      refusal: "There is no matter to work in",
      stored: "Waiting task",
    },
  ])(
    "does not carry out a waiting $asked.toolName that is approved after the removal",
    async ({ asked, refusal, stored }) => {
      const chat = await openMatterChat();
      const { harness, threadId } = chat;
      try {
        harness.script(threadId, [
          {
            toolCalls: [scriptCall("list", READ_MATTER_SCRIPT)],
            type: "step",
          },
          { toolCalls: [asked], type: "step" },
        ]);
        const interruptedRunId = await ask(chat, "Save it");
        const waiting = await harness.lastAssistant(threadId);
        const call = pendingApprovalCallOf(waiting.parts, asked.toolName);

        await endMembership();
        harness.script(threadId, [
          { finishReason: "stop", text: "Not saved.", type: "text" },
        ]);
        await harness.send(
          harness.approveContext({
            call,
            interruptedRunId,
            messageId: waiting.id,
            parts: waiting.parts,
            threadId,
          }),
        );

        expect(await documentNames()).not.toContain(stored);
        expect(await outputOf(chat, asked.toolCallId)).toContain(refusal);
      } finally {
        await harness.close();
      }
    },
  );
});
