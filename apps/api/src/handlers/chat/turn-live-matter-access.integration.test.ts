import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import {
  chatThreads,
  chatToolGrants,
  chatTurns,
  entities,
  workspaceMembers,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import { CREATE_MATTER_DOCUMENT_TOOL_NAME } from "@/api/handlers/chat/tools/create-workspace-document-tools";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  createApprovalHarness,
  pendingApprovalCallOf,
  PLAIN_TOOL_ARGUMENTS,
  PLAIN_TOOL_NAME,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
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
    .insert(workspaceMembers)
    .values({
      id: ids.memberA1wsA1,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    })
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

const openMatterChat = async () => {
  const database = markRlsDatabase(executeRowsDatabase(testDb));
  const identity = {
    organizationId: ids.orgA,
    serverValidatedWorkspaceIds: [ids.wsA1],
    userId: ids.userA1,
  };
  const threadId = createSafeId<"chatThread">();
  threadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Drafting",
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });
  const harness = createApprovalHarness({
    ids,
    model: installScriptedProvider({ testState }),
    safeDb: createMembershipSafeDb(database, identity),
    scopedDb: createMembershipScopedDb(database, identity),
    testDb,
    workspaceId: ids.wsA1,
  });
  return { harness, threadId };
};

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
    // A standing approval: the call runs without a card.
    await testDb.insert(chatToolGrants).values({
      chatThreadId: threadId,
      organizationId: ids.orgA,
      scope: "conversation",
      toolName: CREATE_MATTER_DOCUMENT_TOOL_NAME,
      userId: ids.userA1,
    });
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

  test("does not carry out a waiting call that is approved after the removal", async () => {
    const { harness, threadId } = await openMatterChat();
    try {
      const runId = `run-${Bun.randomUUIDv7()}`;
      harness.script(threadId, [
        { toolCalls: [saveCall("Waiting draft")], type: "step" },
      ]);
      await harness.send(
        harness.sendContext({
          message: question("Draft a letter"),
          runId,
          threadId,
        }),
      );
      const waiting = await harness.lastAssistant(threadId);
      const call = pendingApprovalCallOf(
        waiting.parts,
        CREATE_MATTER_DOCUMENT_TOOL_NAME,
      );

      await endMembership();
      harness.script(threadId, [
        { finishReason: "stop", text: "Not saved.", type: "text" },
      ]);
      await harness.send(
        harness.approveContext({
          call,
          interruptedRunId: runId,
          messageId: waiting.id,
          parts: waiting.parts,
          threadId,
        }),
      );

      expect(await documentNames()).not.toContain("Waiting draft.docx");
      const answered =
        (await harness.lastAssistant(threadId)).parts.find(
          (part) => part.type === "tool-call" && part.id === call.id,
        ) ?? panic("The waiting call is gone from the answer");
      expect(answered).not.toMatchObject({ output: { success: true } });
    } finally {
      await harness.close();
    }
  });
});
