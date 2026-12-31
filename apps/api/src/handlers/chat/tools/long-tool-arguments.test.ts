import {
  chat,
  convertSchemaToJsonSchema,
  EventType,
  validateJsonSchema,
} from "@tanstack/ai";
import type { AdapterYieldChunk, AnyTextAdapter } from "@tanstack/ai";
import { panic } from "better-result";
import {
  afterEach,
  beforeEach,
  expect,
  type Mock,
  mock,
  spyOn,
  test,
} from "bun:test";

import { SPIS_ZN_WITHOUT_COURT_PATTERN } from "@stll/infosoud";
import { createTestClock } from "@stll/test-kit";

import { createCourtProceedingTools } from "@/api/handlers/chat/tools/court-proceeding-tools";
import { withOpenAICompatibleTextRecovery } from "@/api/lib/openai-compatible/adapter";

const clock = createTestClock();

const argumentsWith = (fileNumber: string) => ({
  source: { type: "cz-infosoud", court: "NS", file_number: fileNumber },
});
const LONG = argumentsWith(`1 a 1${" ".repeat(64_000)}x`);

/** The texts the file number's expression was run on. */
const runOn = () =>
  tested.mock.calls.flatMap(([text], call) =>
    String(tested.mock.contexts.at(call)) ===
    String(SPIS_ZN_WITHOUT_COURT_PATTERN)
      ? [text]
      : [],
  );

let tested: Mock<RegExp["test"]>;
beforeEach(() => {
  tested = spyOn(RegExp.prototype, "test");
});
afterEach(() => {
  mock.restore();
});

type FirstAnswer =
  { type: "call"; input: unknown } | { type: "text"; text: string };

/** A model that answers once with `answer` and then ends. */
const answeringAdapter = (answer: FirstAnswer): AnyTextAdapter => {
  let step = 0;
  return {
    kind: "text",
    name: "scripted",
    model: "scripted",
    "~types": {
      providerOptions: {},
      inputModalities: ["text"],
      messageMetadataByModality: {},
      toolCapabilities: [],
      toolCallMetadata: {},
      systemPromptMetadata: undefined,
    },
    async *chatStream({ model, runId = "run-1", threadId }) {
      step += 1;
      const answers = step === 1;
      const timestamp = clock.now();
      const run = { runId, threadId, model, timestamp };
      yield { type: EventType.RUN_STARTED, ...run } satisfies AdapterYieldChunk;
      if (answers && answer.type === "call") {
        const call = { toolCallId: "call-1", timestamp };
        yield {
          type: EventType.TOOL_CALL_START,
          toolCallName: LOOKUP.name,
          ...call,
        } satisfies AdapterYieldChunk;
        yield {
          type: EventType.TOOL_CALL_END,
          input: answer.input,
          ...call,
        } satisfies AdapterYieldChunk;
      }
      if (answers && answer.type === "text") {
        const message = { messageId: "message-1", timestamp };
        yield {
          type: EventType.TEXT_MESSAGE_START,
          role: "assistant",
          ...message,
        } satisfies AdapterYieldChunk;
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          delta: answer.text,
          ...message,
        } satisfies AdapterYieldChunk;
        yield {
          type: EventType.TEXT_MESSAGE_END,
          ...message,
        } satisfies AdapterYieldChunk;
      }
      yield {
        type: EventType.RUN_FINISHED,
        ...run,
        finishReason: answers && answer.type === "call" ? "tool_calls" : "stop",
      } satisfies AdapterYieldChunk;
    },
    structuredOutput: () => panic("No structured output in this test"),
  };
};

const { lookup_court_proceeding: LOOKUP } =
  createCourtProceedingTools("unobserved");

/** What the model reads of its call. */
const resultOf = async (adapter: AnyTextAdapter) => {
  const results: string[] = [];
  for await (const chunk of chat({
    adapter,
    messages: [{ role: "user", content: "Look it up" }],
    threadId: "thread-1",
    tools: [LOOKUP],
  })) {
    if (chunk.type === EventType.TOOL_CALL_RESULT) {
      results.push(
        typeof chunk.content === "string"
          ? chunk.content
          : panic("The result is a text"),
      );
    }
  }
  return results.join("\n");
};

test("a chat call with a text over its length is refused for the length", async () => {
  const result = await resultOf(
    answeringAdapter({ type: "call", input: LONG }),
  );
  expect(result).toContain("Expected <=64");
  expect(runOn()).toEqual([]);
});

test("a chat call with a text of another form is refused for the form", async () => {
  expect(
    await resultOf(
      answeringAdapter({ type: "call", input: argumentsWith("21 C") }),
    ),
  ).toContain("Enter a spisová značka");
  expect(runOn()).toContain("21 C");
});

/** The call as an organization's own AI server may write it: in its text. */
const writtenCall = (fileNumber: string) =>
  withOpenAICompatibleTextRecovery(
    answeringAdapter({
      type: "text",
      text: `<tool_call>${JSON.stringify({
        name: LOOKUP.name,
        arguments: argumentsWith(fileNumber),
      })}</tool_call>`,
    }),
    { replyStart: "answer" },
  );

test("a call written in text is no call when a text is over its length", async () => {
  // Read as a call, its form is refused: the expression was reached.
  await resultOf(writtenCall("21 C"));
  expect(runOn()).toContain("21 C");
  tested.mockClear();
  expect(await resultOf(writtenCall(`1 a 1${" ".repeat(30_000)}x`))).toBe("");
  expect(runOn()).toEqual([]);
});

test("the published schema refuses a text over its length for the length", () => {
  const schema =
    convertSchemaToJsonSchema(LOOKUP.inputSchema, { io: "input" }) ??
    panic("The tool has a schema");
  const messagesOf = (input: unknown) =>
    validateJsonSchema(schema, input).issues?.map(({ message }) => message);
  expect(messagesOf(argumentsWith("21 C 123/2024"))).toBeUndefined();
  expect(runOn()).toEqual(["21 C 123/2024"]);
  tested.mockClear();
  const messages = messagesOf(LONG)?.join("\n");
  expect(messages).toContain("String is too long");
  expect(messages).not.toContain("pattern");
  expect(runOn()).toEqual([]);
});
