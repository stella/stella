import { StreamProcessor, toolDefinition } from "@tanstack/ai";
import type { UIMessage } from "@tanstack/ai-client";
import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { buildCreateDocumentDownloadFileName } from "@stll/api-contract/chat-create-document";
import { CHAT_STEP_LEDGER_KEY } from "@stll/api-contract/chat-step-ledger";
import { CHAT_TURN_BUDGET } from "@stll/chat-limits";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatThreads,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { stampReasoningProvenance } from "@/api/handlers/chat/reasoning-provenance-stamp";
import { CODE_MODE_EXECUTE_TOOL_NAME } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import {
  ASK_USER_TOOL_NAME,
  CREATE_DOCUMENT_TOOL_NAME,
} from "@/api/handlers/chat/tools/native-chat-tool-names";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import type { ChatTurnOutcome } from "@/api/handlers/chat/types";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  HARNESS_CHAT_MODEL_ID,
  PLAIN_TOOL_ARGUMENTS,
  PLAIN_TOOL_NAME,
} from "@/api/tests/helpers/chat-approval-harness";
import type {
  ChatHarness,
  RecordedExchange,
  RecordedPage,
} from "@/api/tests/helpers/chat-approval-harness";
import { buildEngineSnapshot } from "@/api/tests/helpers/chat-fixtures";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import type { ScriptedProviderTestState } from "@/api/tests/helpers/chat-scripted-provider";
import type { WebChatClient } from "@/api/tests/helpers/chat-web-client";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { stabilizeRecordedConversation } from "../../../scripts/recorded-conversation-stabilization";
import type { RecordedConversationSuite } from "./recorded-conversation-suites";

// Recorded conversations: for each scenario, the exact requests the web app's
// chat runtime posted, the SSE bodies the real send pipeline answered with,
// and the thread's message page after every request. The web app replays them
// through its rendered chat (`apps/web/src/components/chat/
// recorded-conversations.dom.test.tsx`), so the cards a user sees are checked
// against what this server really sends, never against hand-built streams.
//
// The committed files must equal a fresh recording: this test fails when they
// drift. Regenerate with `bun run gen:chat-transcripts` in apps/api.

export const registerRecordedConversationSuite = (
  suite: RecordedConversationSuite,
  testState: ScriptedProviderTestState,
) => {
  const FIXTURE_DIR = path.resolve(
    import.meta.dir,
    "../../../../web/src/components/chat/__fixtures__/recorded-conversations",
  );
  const WRITE_ENV = "CHAT_TRANSCRIPTS_WRITE";
  /** Generated files, which the formatter leaves as written. */
  const RECORDING_EXTENSION = ".gen.json";

  let testDb: TestDatabase;
  let ids: TestIds;
  let safeDb: SafeDb;
  let scopedDb: ScopedDb;
  const connectorId = createSafeId<"mcpConnector">();
  const userConnectionId = createSafeId<"mcpUserConnection">();

  beforeAll(async () => {
    const fixture = await getRlsFixture();
    testDb = fixture.testDb;
    ids = fixture.ids;
    scopedDb = driverScopedDb(
      createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
    );
    safeDb = toSafeDbMock(scopedDb);
    await testDb.insert(mcpConnectors).values({
      id: connectorId,
      organizationId: ids.orgA,
      slug: `registry-${connectorId}`,
      displayName: "Registry",
      description: "",
      url: REGISTRY_URL,
      authType: "none",
    });
    await testDb.insert(mcpUserConnections).values({
      id: userConnectionId,
      organizationId: ids.orgA,
      connectorId,
      userId: ids.userA1,
      status: "connected",
    });

    // Refuse recordings from stale installs that omit the committed SDK patch.
    // The model and encrypted signature are the scripted provider's inputs.
    const message = stampReasoningProvenance({
      message: {
        id: "recording-provenance-preflight",
        role: "assistant" as const,
        parts: [
          {
            type: "thinking" as const,
            content: "Recording preflight",
            signature: JSON.stringify({
              id: "rs_recording_preflight",
              encrypted_content: "encrypted-recording-preflight",
            }),
          },
        ],
      },
      model: { provider: "openai", modelId: HARNESS_CHAT_MODEL_ID },
      initialMessages: [],
    });
    expect(message.parts.at(0)).toMatchObject({
      provenance: {
        provider: "openai",
        model: HARNESS_CHAT_MODEL_ID,
        format: "openai-encrypted-content",
      },
    });
    const processor = new StreamProcessor();
    processor.processChunk(buildEngineSnapshot([message]));
    expect(processor.getMessages().at(0)?.parts).toEqual(message.parts);
  });

  afterAll(async () => {
    await testDb.delete(mcpConnectors).where(eq(mcpConnectors.id, connectorId));
    await releaseRlsFixture();
  });

  // --- What a recording holds ------------------------------------------------

  /** What the user did at one step, as the web replay performs it. */
  type RecordedAction =
    | { messageId: string; text: string; type: "send" }
    | {
        decision: "allow-in-conversation" | "allow-once" | "deny";
        toolCallId: string;
        type: "approve";
      }
    /** The page answers an approval on its own, under a conversation grant. */
    | { toolCallId: string; type: "auto-approve" }
    | { answer: string; toolCallId: string; type: "answer" }
    /** A message from the composer that answers the whole card, with the
     *  option picked on it. */
    | { picked: string; reply: string; toolCallId: string; type: "reply" }
    /** The page posts a client tool's result on its own. */
    | { tool: string; toolCallId: string; type: "client-tool" }
    | { type: "stop" }
    | { type: "drop-connection" }
    /** The user reloads the page. */
    | { type: "reload" }
    /** Retry on the latest answer. */
    | { type: "retry" }
    /** Continue on an answer paused on its turn budget: the message it sends. */
    | { messageId: string; text: string; type: "continue" };

  type RecordedStep = {
    action: RecordedAction;
    /** The requests the step led to, in order. */
    exchanges: RecordedExchange[];
  };

  type RecordedConversation = {
    initialPage: RecordedPage;
    scenario: string;
    /** The mode the composer sends in; its default when absent. */
    sendMode?: ChatSendMode;
    steps: RecordedStep[];
    threadId: string;
  };

  /** Runs anonymized, against a service the member connected. */
  const CONNECTED_SERVICE_SCENARIO = "connected-service-call";

  const EXPECTED_FAILED_OUTCOME_SCENARIOS = new Set([
    "error-before-first-chunk",
    "retry",
  ]);

  const assistantMessagesOf = (page: RecordedPage) =>
    asTestRaw<
      {
        metadata?: { turnOutcome?: ChatTurnOutcome };
        parts?: unknown[];
        role?: string;
      }[]
    >(page.messages).filter(({ role }) => role === "assistant");

  // --- Scenarios ---------------------------------------------------------------

  const ASK_USER_INPUT = {
    analysis: "The draft depends on the side the user represents.",
    questions: [{ question: "Which side?", reason: "It decides the draft." }],
  };
  /** The question as a strict-mode provider sends it: every optional field it
   *  leaves out spelled `null` on the wire, which its adapter drops. */
  const ASK_USER_STRICT_ARGUMENTS = JSON.stringify({
    ...ASK_USER_INPUT,
    questions: ASK_USER_INPUT.questions.map((question) => ({
      ...question,
      default: null,
      options: null,
    })),
  });
  const ASK_USER_QUESTION = "Which side?";
  const ASK_USER_ANSWER = "Buyer";
  const ASK_USER_SET_INPUT = {
    analysis: "The draft depends on the side and the term.",
    questions: [
      {
        question: "Which side?",
        reason: "It decides the draft.",
        options: ["Buyer", "Seller"],
      },
      { question: "Which term?", reason: "It sets the end date." },
    ],
  };
  const DRAFT_ARGUMENTS = JSON.stringify({
    name: "Mutual NDA",
    source:
      "@title Mutual NDA\n\nThe parties agree to keep each other's information confidential.",
  });

  const approvalCall = (toolCallId: string) => ({
    arguments: approvalToolArguments(toolCallId),
    toolCallId,
    toolName: APPROVAL_TOOL_NAME,
  });
  const plainCall = (toolCallId: string) => ({
    arguments: PLAIN_TOOL_ARGUMENTS,
    toolCallId,
    toolName: PLAIN_TOOL_NAME,
  });
  const askUserCall = (toolCallId: string) => ({
    arguments: ASK_USER_STRICT_ARGUMENTS,
    input: ASK_USER_INPUT,
    toolCallId,
    toolName: ASK_USER_TOOL_NAME,
  });
  const askUserSetCall = (toolCallId: string) => ({
    arguments: JSON.stringify(ASK_USER_SET_INPUT),
    input: ASK_USER_SET_INPUT,
    toolCallId,
    toolName: ASK_USER_TOOL_NAME,
  });
  const draftCall = (toolCallId: string) => ({
    arguments: DRAFT_ARGUMENTS,
    toolCallId,
    toolName: CREATE_DOCUMENT_TOOL_NAME,
  });
  /** A code-mode run of `typescriptCode`: its result keeps the chat refs the
   *  script returned, verbatim. */
  const codeCall = (toolCallId: string, typescriptCode: string) => ({
    arguments: JSON.stringify({ typescriptCode }),
    toolCallId,
    toolName: CODE_MODE_EXECUTE_TOOL_NAME,
  });
  /** Lists every document of every matter, by ref. */
  const LIST_DOCUMENTS_SCRIPT = `const { matters } = await external_list_matters({});
const found = [];
for (const matter of matters) {
  const { documents } = await external_list_documents({ matter_id: matter.id });
  for (const document of documents) {
    found.push({ id: document.id, matter: matter.id, name: document.name });
  }
}
return found;`;
  /** Lists the documents of `mat_1` alone. */
  const LIST_FIRST_MATTER_SCRIPT = `const { documents } = await external_list_documents({ matter_id: "mat_1" });
return documents.map(({ id, name }) => ({ id, name }));`;
  /** Reads the document the listing showed as `ent_1`. */
  const READ_FIRST_DOCUMENT_SCRIPT = `const document = await external_read_document({ document_id: "ent_1" });
return { id: document.documentId, name: document.name };`;
  // --- A connected service ---

  const REGISTRY_URL = "https://registry.example.test/mcp";
  const REGISTRY_READ = "mcp__external__read_register";
  const REGISTRY_ENTER = "mcp__external__enter_register";
  /** A person the member names, and one only the service names. The prompt
   *  names `[PERSON_1]` as an example, so the chat's first is `[PERSON_2]`. */
  const TYPED_PERSON = "Tomáš Vrbický";
  const RETURNED_PERSON = "Klára Hollensteiner";
  const registryCall = (
    toolCallId: string,
    toolName: string,
    input: { note?: string; query: string },
  ) => ({
    arguments: JSON.stringify({ reference: toolCallId, ...input }),
    toolCallId,
    toolName,
  });

  const detectPeople: typeof anonymizeTextFields = async ({ fields }) => {
    const redactionMap = new Map<string, string>();
    const named = fields.map((field) => {
      let text = field;
      for (const [index, name] of [TYPED_PERSON, RETURNED_PERSON].entries()) {
        const placeholder = `[PERSON_${String(index + 1)}]`;
        if (text.includes(name)) {
          redactionMap.set(placeholder, name);
        }
        text = text.replaceAll(name, () => placeholder);
      }
      return text;
    });
    return await Promise.resolve(
      Result.ok({
        entityCount: redactionMap.size,
        fields: named,
        redactionMap,
      }),
    );
  };

  /** What a chat with the member's connected register runs on. */
  const connectedRegister = () => {
    const inputSchema = toTanStackToolSchema(
      v.object({
        note: v.optional(v.string()),
        query: v.string(),
        reference: v.string(),
      }),
    );
    return {
      boundaryAnonymizer: detectPeople,
      sources: {
        connection: { account: "1", url: REGISTRY_URL, userConnectionId },
        lazyExternalTools: {
          [REGISTRY_READ]: toolDefinition({
            name: REGISTRY_READ,
            description: "Read the register",
            inputSchema,
            needsApproval: true,
          }).server(() => ({ person: RETURNED_PERSON })),
          [REGISTRY_ENTER]: toolDefinition({
            name: REGISTRY_ENTER,
            description: "Enter a person in the register",
            inputSchema,
            needsApproval: true,
          }).server(() => ({ entered: true })),
        },
      },
    } satisfies Partial<Parameters<typeof createApprovalHarness>[0]>;
  };

  const answers = (text: string): ScriptedTurn => ({
    type: "step",
    text,
    toolCalls: [],
  });
  const asks = (
    calls: Extract<ScriptedTurn, { type: "step" }>["toolCalls"],
    text?: string,
    reasoning?: string,
  ): ScriptedTurn => ({
    type: "step",
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(text === undefined ? {} : { text }),
    toolCalls: calls,
  });

  type Recorder = {
    client: WebChatClient;
    exchanges: RecordedExchange[];
    harness: ChatHarness;
    steps: RecordedStep[];
    threadId: SafeId<"chatThread">;
  };

  /**
   * Runs `perform` as one user step and records the requests it started. A
   * step ends once the page is idle, unless `midStream`: the page is still
   * reading its response when the next step begins.
   */
  const step = async (
    recorder: Recorder,
    action: RecordedAction,
    perform: () => Promise<void> | void,
    { midStream = false }: { midStream?: boolean } = {},
  ) => {
    const before = recorder.exchanges.length;
    await perform();
    if (!midStream) {
      await recorder.client.settle();
    }
    recorder.steps.push({
      action,
      exchanges: recorder.exchanges.slice(before),
    });
  };

  const send = async (
    recorder: Recorder,
    text: string,
    ...runs: (readonly ScriptedTurn[])[]
  ) => {
    recorder.harness.script(recorder.threadId, ...runs);
    const messageId = Bun.randomUUIDv7();
    await step(recorder, { messageId, text, type: "send" }, async () => {
      await recorder.client.sendUserMessage(messageId, text);
    });
  };

  const approve = async (
    recorder: Recorder,
    toolCallId: string,
    decision: "allow-in-conversation" | "allow-once" | "deny",
    ...runs: (readonly ScriptedTurn[])[]
  ) => {
    recorder.harness.script(recorder.threadId, ...runs);
    await step(
      recorder,
      { decision, toolCallId, type: "approve" },
      async () =>
        await recorder.client.approve(toolCallId, decision !== "deny"),
    );
  };

  /** The user answers the scripted question of `toolCallId`. */
  const answerQuestion = async (
    recorder: Recorder,
    toolCallId: string,
    ...runs: (readonly ScriptedTurn[])[]
  ) => {
    recorder.harness.script(recorder.threadId, ...runs);
    await step(
      recorder,
      { answer: ASK_USER_ANSWER, toolCallId, type: "answer" },
      async () =>
        await recorder.client.answer(toolCallId, {
          // In the order the web app's ask-user card builds it.
          answers: [{ question: ASK_USER_QUESTION, answer: ASK_USER_ANSWER }],
        }),
    );
  };

  /** The user answers the two questions of `toolCallId` with one message. */
  const replyToQuestions = async (
    recorder: Recorder,
    toolCallId: string,
    { picked, reply }: { picked: string; reply: string },
    ...runs: (readonly ScriptedTurn[])[]
  ) => {
    recorder.harness.script(recorder.threadId, ...runs);
    await step(
      recorder,
      { picked, reply, toolCallId, type: "reply" },
      async () =>
        await recorder.client.answer(toolCallId, {
          answers: [
            { index: 0, question: ASK_USER_QUESTION, selected: [picked] },
          ],
          reply,
        }),
    );
  };

  /** The page approves `toolCallId` on its own, under a conversation grant. */
  const autoApprove = async (
    recorder: Recorder,
    toolCallId: string,
    ...runs: (readonly ScriptedTurn[])[]
  ) => {
    recorder.harness.script(recorder.threadId, ...runs);
    await step(
      recorder,
      { toolCallId, type: "auto-approve" },
      async () => await recorder.client.approve(toolCallId, true),
    );
  };

  /** The web app's own compile of a drafted document, as its result. */
  const draftResult = async () => {
    const compiler: unknown = await import(
      new URL(
        "../../../../web/src/components/chat/create-document-compiler.ts",
        import.meta.url,
      ).href
    );
    const { name, source } = asTestRaw<{ name: string; source: string }>(
      JSON.parse(DRAFT_ARGUMENTS),
    );
    const { compileCreateDocumentSourceToDocument } = asTestRaw<{
      compileCreateDocumentSourceToDocument: (
        source: string,
        options: { titleFallback: string },
      ) =>
        | { fixes: unknown[]; status: "ok"; warnings: unknown[] }
        | { status: "error" };
    }>(compiler);
    const compiled = compileCreateDocumentSourceToDocument(source, {
      titleFallback: name,
    });
    if (compiled.status !== "ok") {
      return expect.unreachable("The scripted draft must compile");
    }
    // In the order the web app's draft settlement builds it, which the posted
    // result keeps.
    return {
      success: true,
      destination: "draft",
      fileName: buildCreateDocumentDownloadFileName(name),
      fixes: compiled.fixes,
      warnings: compiled.warnings,
    };
  };

  /** What the web app's Continue sends, in the recording's language. */
  const continueText = async (): Promise<string> => {
    const catalog: unknown = await import(
      new URL(
        "../../../../web/src/i18n/namespaces/en/chat.json",
        import.meta.url,
      ).href
    );
    return asTestRaw<{
      default: { chat: { turnPaused: { continue: string } } };
    }>(catalog).default.chat.turnPaused.continue;
  };

  /**
   * The live view holds the tool call as far as the scripted model streams
   * it before going quiet at `point`: its arguments (`before-tool-end`), or
   * its arguments and end (`after-tool-end`). Waiting for exactly that last
   * event, not for the call to start, keeps what the page saw before a stop
   * or a dropped connection the same on every run.
   */
  const holdsToolCallUntil =
    (point: "after-tool-end" | "before-tool-end") =>
    (messages: readonly UIMessage[]) =>
      messages.some(({ parts }) =>
        parts.some((part) => {
          if (part.type !== "tool-call") {
            return false;
          }
          if (point === "before-tool-end") {
            return part.arguments !== "";
          }
          return (
            part.state !== "awaiting-input" && part.state !== "input-streaming"
          );
        }),
      );

  /** A model call that goes quiet at `quietAt` while its tool call streams. */
  const quietTurn = (
    quietAt: "after-tool-end" | "before-tool-end",
  ): readonly ScriptedTurn[] => [
    {
      type: "step",
      quietUntilAborted: quietAt,
      text: "Checking the register",
      toolCalls: [plainCall("call-1")],
    },
  ];

  const SCENARIOS = {
    protocol: {
      "single-approval": async (recorder) => {
        await send(recorder, "Delete the NDA", [
          asks([approvalCall("call-1")]),
        ]);
        await approve(recorder, "call-1", "allow-once", [answers("Deleted")]);
      },
      // The first call goes out as the conversation shows it; the second names
      // a person the service gave itself, and one it did not.
      [CONNECTED_SERVICE_SCENARIO]: async (recorder) => {
        await send(
          recorder,
          `Enter what the register says for ${TYPED_PERSON}`,
          [
            asks([
              registryCall("call-1", REGISTRY_READ, { query: "register" }),
            ]),
          ],
        );
        await approve(recorder, "call-1", "allow-once", [
          asks([
            registryCall("call-2", REGISTRY_ENTER, {
              note: "[PERSON_2]",
              query: "[PERSON_3]",
            }),
          ]),
        ]);
        await approve(recorder, "call-2", "allow-once", [answers("Entered")]);
      },
      // The first model answers nothing, so the second one asks.
      "second-model-approval": async (recorder) => {
        await send(recorder, "Delete the NDA", [
          answers(""),
          asks([approvalCall("call-1")]),
        ]);
        await approve(recorder, "call-1", "allow-once", [answers("Deleted")]);
      },
      "approvals-in-one-step": async (recorder) => {
        await send(recorder, "Delete both drafts", [
          asks([approvalCall("call-1"), approvalCall("call-2")]),
        ]);
        await approve(recorder, "call-1", "allow-once");
        await approve(recorder, "call-2", "allow-once", [
          answers("Both deleted"),
        ]);
      },
      // The owning message holds tool results before the approved call, so the
      // engine splits it when it replays the turn.
      "approval-after-tool-result": async (recorder) => {
        await send(recorder, "Tidy the templates", [
          asks([plainCall("call-1")]),
          asks([plainCall("call-2")], undefined, "Two lists to compare"),
          asks([approvalCall("call-3")], "One template is stale"),
        ]);
        await approve(recorder, "call-3", "allow-once", [
          asks([approvalCall("call-4")], "Another one is stale"),
        ]);
        await approve(recorder, "call-4", "allow-once", [answers("Tidied")]);
      },
      deny: async (recorder) => {
        await send(recorder, "Delete the NDA", [
          asks([approvalCall("call-1")]),
        ]);
        await approve(recorder, "call-1", "deny", [answers("Kept the NDA")]);
      },
      "approve-then-another": async (recorder) => {
        await send(recorder, "Delete the NDA", [
          asks([approvalCall("call-1")]),
        ]);
        await approve(recorder, "call-1", "allow-once", [
          asks([approvalCall("call-2")]),
        ]);
        await approve(recorder, "call-2", "allow-once", [answers("Deleted")]);
      },
      "ask-user": async (recorder) => {
        await send(recorder, "Draft the NDA", [asks([askUserCall("call-1")])]);
        await answerQuestion(recorder, "call-1", [answers("Drafted")]);
      },
      // The message is the reply to the card, never a message of its own.
      "ask-user-reply": async (recorder) => {
        await send(recorder, "Draft the NDA", [
          asks([askUserSetCall("call-1")]),
        ]);
        await replyToQuestions(
          recorder,
          "call-1",
          { picked: "Buyer", reply: "Two years, and keep it short" },
          [answers("Drafted")],
        );
      },
      // After the answer the model lists one matter first: the document it
      // refs there must not take a ref the earlier listing showed for another.
      "code-mode-refs-mint-first": async (recorder) => {
        await send(recorder, "Which documents do we hold?", [
          asks([codeCall("call-1", LIST_DOCUMENTS_SCRIPT)]),
          asks([askUserCall("call-2")], "Two documents"),
        ]);
        await answerQuestion(recorder, "call-2", [
          asks([codeCall("call-3", LIST_FIRST_MATTER_SCRIPT)]),
          asks([codeCall("call-4", READ_FIRST_DOCUMENT_SCRIPT)]),
          answers("Read the first one"),
        ]);
      },
      // The user has allowed the tool for this conversation, so the page answers
      // each of its approvals as the card appears.
      // The user allows the tool for the conversation on its first card; the page
      // answers the next one on its own.
      "allow-in-conversation": async (recorder) => {
        await send(recorder, "Delete the NDA", [
          asks([approvalCall("call-1")]),
        ]);
        await approve(recorder, "call-1", "allow-in-conversation", [
          asks([approvalCall("call-2")], "And the older copy"),
        ]);
        await autoApprove(recorder, "call-2", [answers("Both deleted")]);
      },
    },
    lifecycle: {
      // A code-mode result shows the model refs; the answer to a question is a
      // new request, which reads a document by the ref the result showed.
      "code-mode-refs-after-answer": async (recorder) => {
        await send(recorder, "Which documents do we hold?", [
          asks([codeCall("call-1", LIST_DOCUMENTS_SCRIPT)]),
          asks([askUserCall("call-2")], "Two documents"),
        ]);
        await answerQuestion(recorder, "call-2", [
          asks([codeCall("call-3", READ_FIRST_DOCUMENT_SCRIPT)]),
          answers("Read the first one"),
        ]);
      },
      // The same across an approval.
      "code-mode-refs-after-approval": async (recorder) => {
        await send(recorder, "Which documents do we hold?", [
          asks([codeCall("call-1", LIST_DOCUMENTS_SCRIPT)]),
          asks([approvalCall("call-2")], "One draft is stale"),
        ]);
        await approve(recorder, "call-2", "allow-once", [
          asks([codeCall("call-3", READ_FIRST_DOCUMENT_SCRIPT)]),
          answers("Deleted the draft and read the first document"),
        ]);
      },
      "client-tool": async (recorder) => {
        await send(recorder, "Draft it as a document", [
          asks([draftCall("call-1")]),
        ]);
        recorder.harness.script(recorder.threadId, [
          answers("The draft is open in the panel"),
        ]);
        const output = await draftResult();
        await step(
          recorder,
          {
            tool: CREATE_DOCUMENT_TOOL_NAME,
            toolCallId: "call-1",
            type: "client-tool",
          },
          async () =>
            await recorder.client.runClientTool(
              "call-1",
              CREATE_DOCUMENT_TOOL_NAME,
              output,
            ),
        );
      },
      // The process serving an approved call dies mid-run; the user reloads and
      // the next message settles the turn it left behind.
      "approval-connection-lost": async (recorder) => {
        await send(recorder, "Delete the NDA", [
          asks([approvalCall("call-1")]),
        ]);
        recorder.harness.crashDuringNextRequest(recorder.threadId);
        await approve(recorder, "call-1", "allow-once", [{ type: "stall" }]);
        await step(recorder, { type: "reload" }, async () => {
          recorder.client.dispose();
          recorder.client = await recorder.harness.openWebClient(
            recorder.threadId,
          );
        });
        await send(recorder, "Thanks", [answers("Anything else?")]);
      },
      "conversation-grant": async (recorder) => {
        await send(recorder, "Delete the NDA", [
          asks([approvalCall("call-1")]),
        ]);
        await autoApprove(recorder, "call-1", [
          asks([approvalCall("call-2")], "And the older copy"),
        ]);
        await autoApprove(recorder, "call-2", [answers("Both deleted")]);
      },
      // Retry on an answer that failed, and on one that waits on a card.
      retry: async (recorder) => {
        await send(recorder, "Draft the NDA", [
          { message: "Scripted provider failure", type: "fail-before-output" },
        ]);
        recorder.harness.script(recorder.threadId, [
          asks([approvalCall("call-1")]),
        ]);
        await step(recorder, { type: "retry" }, async () => {
          await recorder.client.resend();
        });
        recorder.harness.script(recorder.threadId, [answers("Drafted")]);
        await step(recorder, { type: "retry" }, async () => {
          await recorder.client.resend();
        });
      },
      // The turn reaches its budget at a step boundary and pauses; nothing
      // runs until the user's Continue sends the next message.
      "paused-turn": async (recorder) => {
        recorder.harness.limitTurnBudget(recorder.threadId, {
          maxToolCalls: 2,
          maxPromptTokens: CHAT_TURN_BUDGET.maxPromptTokens,
        });
        await send(recorder, "List every template", [
          asks([plainCall("call-1")]),
          asks([plainCall("call-2")], "Some lists are long"),
        ]);
        const pausedPage = recorder.steps.at(-1)?.exchanges.at(-1)?.page;
        if (pausedPage === undefined) {
          expect.unreachable("The paused step must record its page");
        }
        const pausedMessage = assistantMessagesOf(pausedPage).at(-1);
        expect(pausedMessage?.metadata?.turnOutcome).toEqual({
          type: "paused",
          reason: "tool-calls",
          toolCalls: 2,
        });
        expect(
          asTestRaw<{ output?: unknown; type?: string }[]>(
            pausedMessage?.parts ?? [],
          ).filter(
            ({ output, type }) => type === "tool-call" && output !== undefined,
          ),
        ).toHaveLength(2);
        recorder.harness.script(recorder.threadId, [
          answers("Listed every template"),
        ]);
        const text = await continueText();
        const messageId = Bun.randomUUIDv7();
        await step(
          recorder,
          { messageId, text, type: "continue" },
          async () => {
            await recorder.client.sendUserMessage(messageId, text);
          },
        );
        const completedPage = recorder.steps.at(-1)?.exchanges.at(-1)?.page;
        if (completedPage === undefined) {
          expect.unreachable("The Continue step must record its page");
        }
        expect(
          assistantMessagesOf(completedPage).at(-1)?.metadata?.turnOutcome,
        ).toEqual({ type: "completed" });
      },
      "error-before-first-chunk": async (recorder) => {
        await send(recorder, "Draft the NDA", [
          { message: "Scripted provider failure", type: "fail-before-output" },
        ]);
      },
      "stop-mid-stream": async (recorder) => {
        await sendUntilQuiet(recorder, "after-tool-end");
        await step(recorder, { type: "stop" }, async () => {
          await recorder.client.stop();
        });
      },
      "stop-mid-tool-input": async (recorder) => {
        await sendUntilQuiet(recorder, "before-tool-end");
        await step(recorder, { type: "stop" }, async () => {
          await recorder.client.stop();
        });
      },
      // The process serving the turn dies after a tool call ran, and the next
      // message settles the turn it left behind.
      "interrupted-turn": async (recorder) => {
        recorder.harness.crashDuringNextRequest(recorder.threadId);
        await send(recorder, "List the templates", [
          asks([plainCall("call-1")]),
          { type: "stall" },
        ]);
        // After a failed request the page reloads the thread from the server.
        recorder.client.dispose();
        recorder.client = await recorder.harness.openWebClient(
          recorder.threadId,
        );
        await send(recorder, "Thanks", [answers("Anything else?")]);
      },
      "connection-drop": async (recorder) => {
        const continued = Promise.withResolvers<undefined>();
        recorder.harness.streamLive(recorder.threadId);
        recorder.harness.script(recorder.threadId, [
          {
            type: "step",
            text: "Checking the register",
            toolCalls: [plainCall("call-1")],
            pause: {
              at: "before-tool-end",
              wait: async () => await continued.promise,
            },
          },
          // Delivery can disconnect while the same producer keeps iterating.
          answers("Checked the register"),
        ]);
        const messageId = Bun.randomUUIDv7();
        await step(
          recorder,
          { messageId, text: "Check the register", type: "send" },
          async () =>
            await recorder.client.startUserMessage(
              messageId,
              "Check the register",
              holdsToolCallUntil("before-tool-end"),
            ),
          { midStream: true },
        );
        expect(recorder.harness.modelOptionsOf(recorder.threadId)).toHaveLength(
          1,
        );
        await step(recorder, { type: "drop-connection" }, () => {
          recorder.harness.dropConnection(recorder.threadId);
          // Closing delivery leaves production alive; once its input is ready,
          // read-only reconnection catches up to the completed transcript.
          continued.resolve(undefined);
        });
        await recorder.harness.expectSoundWebClient({
          client: recorder.client,
          threadId: recorder.threadId,
        });
        expect(recorder.harness.modelOptionsOf(recorder.threadId)).toHaveLength(
          2,
        );
      },
    },
  } as const satisfies Record<
    RecordedConversationSuite,
    Record<string, (recorder: Recorder) => Promise<void>>
  >;

  /** Sends a message whose model call goes quiet while a tool call streams. */
  async function sendUntilQuiet(
    recorder: Recorder,
    quietAt: "after-tool-end" | "before-tool-end",
  ) {
    recorder.harness.streamLive(recorder.threadId);
    recorder.harness.script(recorder.threadId, quietTurn(quietAt));
    const messageId = Bun.randomUUIDv7();
    const text = "Check the register";
    await step(
      recorder,
      { messageId, text, type: "send" },
      async () => {
        await recorder.client.startUserMessage(
          messageId,
          text,
          holdsToolCallUntil(quietAt),
        );
      },
      { midStream: true },
    );
  }

  /**
   * Records `scenario`. A step that fails still leaves the steps before it
   * recorded, which is what a mutation run replays in the web app.
   */
  const recordScenario = async (
    scenario: string,
    run: (recorder: Recorder) => Promise<void>,
  ): Promise<{ failure: unknown; recording: RecordedConversation }> => {
    const sendMode =
      scenario === CONNECTED_SERVICE_SCENARIO
        ? CHAT_SEND_MODE.anonymized
        : undefined;
    const context =
      sendMode === undefined ? undefined : { getSendMode: () => sendMode };
    const harness = createApprovalHarness({
      ...(scenario === CONNECTED_SERVICE_SCENARIO ? connectedRegister() : {}),
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    try {
      const exchanges = harness.recordThread(threadId);
      const initialPage = await harness.readPage(threadId);
      const client = await harness.openWebClient(threadId, { context });
      const recorder: Recorder = {
        client,
        exchanges,
        harness,
        steps: [],
        threadId,
      };
      let failure: unknown;
      try {
        await run(recorder);
        // The recording keeps what the page saw; which target each stored ref
        // names in each request is only visible to the server, so it is checked
        // here, on every scenario.
        harness.expectStableRefs(threadId);
        // A code step's ledger is for the page; no model call is handed one,
        // on its own turn or when a later turn replays it.
        expect(
          harness
            .promptsOf(threadId)
            .flat()
            .filter((block) => block.includes(CHAT_STEP_LEDGER_KEY)),
        ).toEqual([]);
      } catch (error) {
        failure = error;
      } finally {
        recorder.client.dispose();
      }
      return {
        failure,
        recording: {
          initialPage,
          scenario,
          ...(sendMode === undefined ? {} : { sendMode }),
          steps: recorder.steps,
          threadId,
        },
      };
    } finally {
      await harness.close();
      await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
    }
  };

  const checkRecording = async (
    scenario: string,
    run: (recorder: Recorder) => Promise<void>,
  ) => {
    const { failure, recording } = await recordScenario(scenario, run);
    const recorded = stabilizeRecordedConversation(recording);
    const file = path.join(FIXTURE_DIR, `${scenario}${RECORDING_EXTENSION}`);
    // A message the page never posted is a finding, never a recording: writing
    // it would make the committed file expect the page to drop it.
    const unposted = recording.steps.flatMap(({ action, exchanges }, index) =>
      (action.type === "send" ||
        action.type === "retry" ||
        action.type === "continue") &&
      exchanges.length === 0
        ? [`step ${String(index + 1)} (${action.type})`]
        : [],
    );
    expect(unposted).toEqual([]);
    const failedOutcomes = recording.steps.flatMap(({ exchanges }, index) =>
      exchanges.flatMap(({ page }) =>
        assistantMessagesOf(page).flatMap(({ metadata }) =>
          metadata?.turnOutcome?.type === "failed"
            ? [`step ${String(index + 1)}`]
            : [],
        ),
      ),
    );
    if (!EXPECTED_FAILED_OUTCOME_SCENARIOS.has(scenario)) {
      expect(failedOutcomes).toEqual([]);
    }
    // A scenario step that failed is the finding, not a stale file.
    expect(failure).toBeUndefined();
    if (process.env[WRITE_ENV] === "1") {
      writeFileSync(file, recorded);
    }
    expect(existsSync(file)).toBe(true);
    // Regenerate with `bun run gen:chat-transcripts` in apps/api.
    expect(readFileSync(file, "utf-8")).toBe(recorded);
  };

  const recordedFilenames = Object.values(SCENARIOS).flatMap((scenarios) =>
    Object.keys(scenarios).map(
      (scenario) => `${scenario}${RECORDING_EXTENSION}`,
    ),
  );

  describe("recorded conversations", () => {
    for (const [scenario, run] of Object.entries(SCENARIOS[suite])) {
      test(`the committed recording of ${scenario} matches the server`, async () => {
        await checkRecording(scenario, run);
      }, 60_000);
    }

    test("every committed recording belongs to a scenario", () => {
      const recordings = new Set(recordedFilenames);
      if (process.env[WRITE_ENV] === "1") {
        // A scenario that no longer exists leaves no recording behind.
        for (const name of readdirSync(FIXTURE_DIR)) {
          if (name.endsWith(RECORDING_EXTENSION) && !recordings.has(name)) {
            rmSync(path.join(FIXTURE_DIR, name));
          }
        }
      }
      // Only orphans fail here: each scenario's own test requires its file,
      // and a scenario of a suite that has not run yet has none to compare.
      expect(
        readdirSync(FIXTURE_DIR).filter(
          (name) => name.endsWith(RECORDING_EXTENSION) && !recordings.has(name),
        ),
      ).toEqual([]);
    });
  });
};
