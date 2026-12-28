import { panic } from "better-result";
import { afterAll, expect } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { CODE_MODE_EXECUTE_TOOL_NAME } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
} from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import type { ScriptedRun } from "@/api/tests/helpers/chat-scripted-provider";
import type { WebChatClient } from "@/api/tests/helpers/chat-web-client";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** Reads every matter's documents and returns only how many there are. */
export const COUNT_DOCUMENTS_SCRIPT = `const { matters } = await external_list_matters({});
let count = 0;
for (const matter of matters) {
  const { documents } = await external_list_documents({ matter_id: matter.id });
  count += documents.length;
}
return count;`;

const READ_CALL_ID = "call-read";
export const APPROVAL_CALL_ID = "call-delete";

export const says = (text: string): ScriptedTurn => ({
  type: "step",
  text,
  toolCalls: [],
});

/** Runs a script over the matters, then asks to delete a document. */
export const firstRunOf = (typescriptCode: string): ScriptedRun => [
  {
    type: "step",
    toolCalls: [
      {
        arguments: JSON.stringify({ typescriptCode }),
        toolCallId: READ_CALL_ID,
        toolName: CODE_MODE_EXECUTE_TOOL_NAME,
      },
    ],
  },
  {
    type: "step",
    toolCalls: [
      {
        arguments: approvalToolArguments("old draft"),
        toolCallId: APPROVAL_CALL_ID,
        toolName: APPROVAL_TOOL_NAME,
      },
    ],
  },
];

export const FAILS_BEFORE_ITS_FIRST_WORD: ScriptedRun = [
  { type: "fail-before-output", message: "The model is overloaded" },
];

type Conversation = {
  client: WebChatClient;
  harness: ChatHarness;
  threadId: SafeId<"chatThread">;
};

type FixtureState = {
  ids: TestIds;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  testDb: TestDatabase;
};

type ContinuedAnswerMattersTestState = Parameters<
  typeof installScriptedProvider
>[0]["testState"] & {
  beforeAll: (setup: () => void | Promise<void>) => void;
};

/**
 * Shared PGlite/RLS fixture and conversation helpers for integration tests
 * covering continued-answer matter scope and first-message edits.
 */
export const createContinuedAnswerMattersFixture = (
  testState: ContinuedAnswerMattersTestState,
) => {
  let state: FixtureState | undefined;
  const seededThreadIds: SafeId<"chatThread">[] = [];

  const ready = (): FixtureState =>
    state ?? panic("Continued-answer matters fixture has not initialized");

  testState.beforeAll(async () => {
    const fixture = await getRlsFixture();
    const scopedDb = driverScopedDb(
      createScopedDb(
        fixture.testDb,
        [fixture.ids.wsA1, fixture.ids.wsA2],
        fixture.ids.orgA,
        fixture.ids.userA1,
      ),
    );
    state = {
      ids: fixture.ids,
      safeDb: toSafeDbMock(scopedDb),
      scopedDb,
      testDb: fixture.testDb,
    };
  });

  afterAll(async () => {
    if (state !== undefined && seededThreadIds.length > 0) {
      await state.testDb
        .delete(chatThreads)
        .where(inArray(chatThreads.id, seededThreadIds));
    }
    await releaseRlsFixture();
  });

  const openConversation = async (): Promise<Conversation> => {
    const { ids, safeDb, scopedDb, testDb } = ready();
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(threadId);
    return { client: await harness.openWebClient(threadId), harness, threadId };
  };

  const mattersOfThread = async (threadId: SafeId<"chatThread">) => {
    const { testDb } = ready();
    const thread = (
      await testDb
        .select({ matters: chatThreads.dataWorkspaceIds })
        .from(chatThreads)
        .where(eq(chatThreads.id, threadId))
    ).at(0);
    return thread?.matters.toSorted() ?? expect.unreachable("No thread");
  };

  const answerOf = async ({
    harness,
    threadId,
  }: Conversation): Promise<ChatMessage> =>
    (await harness.readThreadMessages(threadId)).find(({ parts }) =>
      parts.some(
        (part) => part.type === "tool-call" && part.id === READ_CALL_ID,
      ),
    ) ?? expect.unreachable("No answer with the reading call");

  const readMatters = () => {
    const { ids } = ready();
    return [ids.wsA1, ids.wsA2].toSorted();
  };

  return { answerOf, mattersOfThread, openConversation, readMatters };
};
