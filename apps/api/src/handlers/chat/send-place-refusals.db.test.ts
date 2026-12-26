import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { asc, eq } from "drizzle-orm";
import type * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import type { ChatLocalRunTarget } from "@stll/api-contract/chat-run-target";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract/error";

import { chatMessages, chatThreads, chatTurns } from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import type { agUiSendMessageBodySchema } from "@/api/handlers/chat/chat-schema";
import { chatRoute } from "@/api/handlers/chat/routes";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import type { ChatPart } from "@/api/handlers/chat/types";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { storedChatRunTarget } from "@/api/lib/chat/run-target";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real sign-ins and PGlite queries run in-process.
setDefaultTimeout(120_000);

let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

type SendBody = v.InferInput<typeof agUiSendMessageBodySchema>;
type SendProps = SendBody["forwardedProps"];

const CODEX: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

const newId = () => Bun.randomUUIDv7();

const QUESTION = "Which side do we act for?";
const CALL_ID = "call-side";
const answerWith = (answer: string) => ({
  answers: [{ question: QUESTION, answer }],
});

const askedInput = {
  analysis: "The draft depends on it.",
  questions: [{ question: QUESTION, reason: "It decides the draft." }],
};
/** A reply that asked a question, with the member's answer. */
const ANSWERED_QUESTION = [
  {
    type: "tool-call",
    id: CALL_ID,
    name: ASK_USER_TOOL_NAME,
    arguments: JSON.stringify(askedInput),
    input: askedInput,
    state: "complete",
    output: answerWith("The buyer"),
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
  },
  {
    type: "tool-result",
    toolCallId: CALL_ID,
    content: JSON.stringify(answerWith("The buyer")),
    state: "complete",
  },
] satisfies ChatPart[];

const REFUSALS = [
  {
    name: "a message whose chat moved since it was shown",
    status: 409,
    code: CHAT_HISTORY_CHANGED_ERROR_CODE,
    props: (_answeredId: string) =>
      ({
        message: {
          id: newId(),
          role: "user",
          parts: [{ type: "text", content: "How long is the lease?" }],
        },
        shownPlace: { kind: "cloud" },
      }) satisfies Partial<SendProps>,
  },
  {
    name: "an answer given again to a chat on a computer",
    status: 400,
    code: AI_FAILURE_CODES.local_runner_harness_unavailable,
    props: (answeredId: string) =>
      ({
        message: { id: newId(), role: "assistant", parts: [] },
        turnIntent: CHAT_TURN_INTENT.answerAgain,
        answerAgain: {
          messageId: answeredId,
          toolCallId: CALL_ID,
          output: answerWith("The seller"),
        },
      }) satisfies Partial<SendProps>,
  },
];

describe("a send refused for where it would run", () => {
  // The route streams events, so a page reads a refusal only as the route
  // words it: the status and a JSON body that names the code.
  test.each(REFUSALS)(
    "$name reaches the page as a JSON refusal and leaves the chat as it was",
    async ({ code, props, status }) => {
      const member = await createHumanSession({
        email: `place-${newId()}@stella.dev`,
        orgName: `Place ${newId()}`,
        orgSlugPrefix: "place",
      });
      const userId = toSafeId<"user">(member.userId);
      const threadId = createSafeId<"chatThread">();
      await db.insert(chatThreads).values({
        id: threadId,
        organizationId: toSafeId<"organization">(member.organizationId),
        userId,
        title: "Lease",
        ...storedChatRunTarget(CODEX),
      });
      const answeredId = createSafeId<"chatMessage">();
      await db.insert(chatMessages).values([
        {
          id: createSafeId<"chatMessage">(),
          threadId,
          userId,
          role: "user",
          content: toPersistedChatMessageContentV3({
            data: [{ type: "text", content: "Draft a supply agreement" }],
          }),
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        },
        {
          id: answeredId,
          threadId,
          userId,
          role: "assistant",
          content: toPersistedChatMessageContentV3({ data: ANSWERED_QUESTION }),
          createdAt: new Date("2026-01-01T00:00:01.000Z"),
        },
      ]);
      const storedMessages = async () =>
        await db
          .select()
          .from(chatMessages)
          .where(eq(chatMessages.threadId, threadId))
          .orderBy(asc(chatMessages.createdAt));
      const before = await storedMessages();
      expect(before).toHaveLength(2);
      const runId = newId();
      const sent = props(answeredId);

      await using api = serveRoutesForTest(chatRoute);
      const response = await api.fetch(
        new Request("http://localhost/chat", {
          method: "POST",
          headers: {
            accept: "text/event-stream",
            "content-type": "application/json",
            cookie: member.cookieHeader,
            origin: "http://localhost:3000",
          },
          body: JSON.stringify({
            threadId,
            runId,
            state: {},
            messages: [sent.message],
            tools: [],
            context: [],
            forwardedProps: {
              threadId,
              runId,
              contextMatterIds: [],
              sendMode: CHAT_SEND_MODE.rawOverride,
              ...sent,
            },
          } satisfies SendBody),
        }),
      );

      const text = await response.text();
      expect(response.status, text).toBe(status);
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
      expect(JSON.parse(text)).toMatchObject({ code });
      expect(await storedMessages()).toEqual(before);
      expect(await db.$count(chatTurns, eq(chatTurns.threadId, threadId))).toBe(
        0,
      );
    },
  );
});
