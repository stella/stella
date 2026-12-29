import { EventType } from "@tanstack/ai";
import type { AdapterYieldChunk } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { withTextRecovery } from "@/api/lib/openai-compatible/stream-text-recovery";
import {
  recoverText,
  TEXT_RECOVERY_MODE,
} from "@/api/lib/openai-compatible/text-recovery";
import type {
  OfferedTool,
  TextRecoveryMode,
} from "@/api/lib/openai-compatible/text-recovery";

const MODEL = "qwen3:32b";
const TIMESTAMP = 1_765_000_000_000;
const MESSAGE_ID = "chatcmpl-msg-1";
const RUN = { runId: "run-1", threadId: "thread-1" } as const;

const searchCaseLaw: OfferedTool = {
  name: "search_case_law",
  inputJsonSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
  accepts: (args) =>
    typeof args["query"] === "string" && Object.keys(args).length === 1,
};

const meta = { model: MODEL, timestamp: TIMESTAMP } as const;

type ChunkType = AdapterYieldChunk["type"];

type FinishReason = "stop" | "length" | "tool_calls";

type AdapterRunOptions = {
  deltas: readonly string[];
  finishReason?: FinishReason;
  /** Chunks the server sends before the text, such as extracted reasoning. */
  before?: readonly AdapterYieldChunk[];
  /** Chunks the server sends after the text, such as structured tool calls. */
  after?: readonly AdapterYieldChunk[];
};

/** The event order of the Chat Completions adapter for one streamed answer. */
const adapterRun = ({
  deltas,
  finishReason = "stop",
  before = [],
  after = [],
}: AdapterRunOptions): AdapterYieldChunk[] => {
  let content = "";
  const textEvents: AdapterYieldChunk[] = deltas.map((delta) => {
    content += delta;
    return {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: MESSAGE_ID,
      delta,
      content,
      ...meta,
    };
  });
  return [
    { type: EventType.RUN_STARTED, ...RUN, ...meta },
    ...before,
    ...(deltas.length === 0
      ? []
      : [
          {
            type: EventType.TEXT_MESSAGE_START,
            messageId: MESSAGE_ID,
            role: "assistant",
            ...meta,
          } satisfies AdapterYieldChunk,
          ...textEvents,
        ]),
    ...after,
    ...(deltas.length === 0
      ? []
      : [
          {
            type: EventType.TEXT_MESSAGE_END,
            messageId: MESSAGE_ID,
            ...meta,
          } satisfies AdapterYieldChunk,
        ]),
    { type: EventType.RUN_FINISHED, ...RUN, ...meta, finishReason },
  ];
};

async function* streamOf(
  chunks: readonly AdapterYieldChunk[],
): AsyncGenerator<AdapterYieldChunk> {
  yield* chunks;
}

type RecoverStreamOptions = {
  initialMode?: TextRecoveryMode;
};

const recoverStream = async (
  chunks: readonly AdapterYieldChunk[],
  { initialMode = TEXT_RECOVERY_MODE.text }: RecoverStreamOptions = {},
): Promise<AdapterYieldChunk[]> => {
  let nextId = 0;
  return Array.fromAsync(
    withTextRecovery(streamOf(chunks), {
      initialMode,
      offeredTools: [searchCaseLaw],
      newToolCallId: () => {
        nextId += 1;
        return `recovered-${nextId}`;
      },
    }),
  );
};

const typesOf = (chunks: readonly AdapterYieldChunk[]): string[] =>
  chunks.map(({ type }) => type);

type Reconstruction = {
  text: string;
  reasoning: string;
  calls: { name: string; input: unknown }[];
};

/** What a client rebuilds from the stream, also checking message nesting. */
const reconstruct = (chunks: readonly AdapterYieldChunk[]): Reconstruction => {
  const open = { text: false, reasoning: false };
  const result: Reconstruction = { text: "", reasoning: "", calls: [] };
  for (const chunk of chunks) {
    switch (chunk.type) {
      case EventType.TEXT_MESSAGE_START:
        expect(open).toEqual({ text: false, reasoning: false });
        open.text = true;
        break;
      case EventType.TEXT_MESSAGE_CONTENT:
        expect(open.text).toBe(true);
        result.text += chunk.delta;
        expect(chunk.content).toBe(result.text);
        break;
      case EventType.TEXT_MESSAGE_END:
        expect(open.text).toBe(true);
        open.text = false;
        break;
      case EventType.REASONING_MESSAGE_START:
        expect(open).toEqual({ text: false, reasoning: false });
        open.reasoning = true;
        break;
      case EventType.REASONING_MESSAGE_CONTENT:
        expect(open.reasoning).toBe(true);
        result.reasoning += chunk.delta;
        break;
      case EventType.REASONING_MESSAGE_END:
        expect(open.reasoning).toBe(true);
        open.reasoning = false;
        break;
      case "TOOL_CALL_END" satisfies ChunkType:
        result.calls.push({
          name: chunk.toolCallName ?? "",
          input: chunk.input,
        });
        break;
      case EventType.RUN_FINISHED:
        expect(open).toEqual({ text: false, reasoning: false });
        break;
      case "ACTIVITY_DELTA" satisfies ChunkType:
      case "ACTIVITY_SNAPSHOT" satisfies ChunkType:
      case "CUSTOM" satisfies ChunkType:
      case "TOOL_CALL_START" satisfies ChunkType:
      case EventType.TEXT_MESSAGE_CHUNK:
      case EventType.TOOL_CALL_ARGS:
      case EventType.TOOL_CALL_CHUNK:
      case EventType.TOOL_CALL_RESULT:
      case EventType.STATE_SNAPSHOT:
      case EventType.STATE_DELTA:
      case EventType.MESSAGES_SNAPSHOT:
      case EventType.RAW:
      case EventType.RUN_STARTED:
      case EventType.RUN_ERROR:
      case EventType.STEP_STARTED:
      case EventType.STEP_FINISHED:
      case EventType.REASONING_START:
      case EventType.REASONING_MESSAGE_CHUNK:
      case EventType.REASONING_END:
      case EventType.REASONING_ENCRYPTED_VALUE:
      case EventType.SUBAGENT_STARTED:
      case EventType.SUBAGENT_FINISHED:
      case EventType.SUBAGENT_ERROR:
        break;
      default:
        chunk satisfies never;
    }
  }
  return result;
};

describe("withTextRecovery", () => {
  test("passes plain text through as one text message", async () => {
    const output = await recoverStream(
      adapterRun({ deltas: ["Rent is ", "due monthly."] }),
    );
    expect(typesOf(output)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(output.at(3)).toEqual({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: MESSAGE_ID,
      delta: "due monthly.",
      content: "Rent is due monthly.",
      ...meta,
    });
  });

  test("moves inline reasoning to reasoning events before the text", async () => {
    const output = await recoverStream(
      adapterRun({
        deltas: ["<thi", "nk>Check § 2235", "</th", "ink>\n\nIt applies."],
      }),
    );
    expect(typesOf(output)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(output.at(2)).toEqual({
      type: EventType.REASONING_MESSAGE_START,
      messageId: `${MESSAGE_ID}-reasoning-1`,
      role: "reasoning",
      ...meta,
    });
    expect(reconstruct(output)).toEqual({
      text: "\n\nIt applies.",
      reasoning: "Check § 2235",
      calls: [],
    });
  });

  test("emits a recovered call as tool-call events and finishes with tool_calls", async () => {
    const output = await recoverStream(
      adapterRun({
        deltas: [
          "<tool_call>\n",
          '{"name": "search_case_law", "arguments": {"query": "výpověď nájmu"}}',
          "\n</tool_call>",
        ],
      }),
    );
    expect(output).toEqual([
      { type: EventType.RUN_STARTED, ...RUN, ...meta },
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "recovered-1",
        toolCallName: "search_case_law",
        parentMessageId: MESSAGE_ID,
        ...meta,
      },
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "recovered-1",
        delta: '{"query":"výpověď nájmu"}',
        ...meta,
      },
      {
        type: EventType.TOOL_CALL_END,
        toolCallId: "recovered-1",
        toolCallName: "search_case_law",
        args: '{"query":"výpověď nájmu"}',
        input: { query: "výpověď nájmu" },
        ...meta,
      },
      {
        type: EventType.RUN_FINISHED,
        ...RUN,
        ...meta,
        finishReason: "tool_calls",
      },
    ]);
  });

  test("keeps a length finish reason when a call was recovered", async () => {
    const output = await recoverStream(
      adapterRun({
        deltas: ['<function=search_case_law>{"query": "a"}</function>'],
        finishReason: "length",
      }),
    );
    expect(output.at(-1)).toEqual({
      type: EventType.RUN_FINISHED,
      ...RUN,
      ...meta,
      finishReason: "length",
    });
  });

  test("passes server reasoning and structured tool calls through unchanged", async () => {
    const before: AdapterYieldChunk[] = [
      { type: EventType.REASONING_START, messageId: "reasoning-srv", ...meta },
      {
        type: EventType.REASONING_MESSAGE_START,
        messageId: "reasoning-srv",
        role: "reasoning",
        ...meta,
      },
      {
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: "reasoning-srv",
        delta: "Server-side reasoning.",
        ...meta,
      },
      {
        type: EventType.REASONING_MESSAGE_END,
        messageId: "reasoning-srv",
        ...meta,
      },
      { type: EventType.REASONING_END, messageId: "reasoning-srv", ...meta },
    ];
    const after: AdapterYieldChunk[] = [
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "call_srv",
        toolCallName: "search_case_law",
        parentMessageId: MESSAGE_ID,
        index: 0,
        ...meta,
      },
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "call_srv",
        delta: '{"query":"b"}',
        ...meta,
      },
      {
        type: EventType.TOOL_CALL_END,
        toolCallId: "call_srv",
        toolCallName: "search_case_law",
        args: '{"query":"b"}',
        input: { query: "b" },
        ...meta,
      },
    ];
    const input = adapterRun({
      deltas: ["Searching."],
      before,
      after,
      finishReason: "tool_calls",
    });
    const output = await recoverStream(input);
    for (const chunk of [...before, ...after]) {
      expect(output).toContain(chunk);
    }
    expect(
      output.filter((chunk) => [...before, ...after].includes(chunk)),
    ).toEqual([...before, ...after]);
    expect(output.at(-1)).toBe(input.at(-1));
  });

  test("never opens a text message for a call with no text around it", async () => {
    const output = await recoverStream(
      adapterRun({
        deltas: ['\n<function=search_case_law>{"query": "a"}</function>\n'],
      }),
    );
    expect(typesOf(output)).not.toContain(EventType.TEXT_MESSAGE_START);
  });

  test("flushes held text before a run error", async () => {
    const chunks: AdapterYieldChunk[] = [
      { type: EventType.RUN_STARTED, ...RUN, ...meta },
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: MESSAGE_ID,
        role: "assistant",
        ...meta,
      },
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: MESSAGE_ID,
        delta: "Partial <thi",
        content: "Partial <thi",
        ...meta,
      },
      {
        type: EventType.RUN_ERROR,
        message: "Chat Completions stream ended without a finish_reason",
        code: "incomplete-stream",
        ...meta,
      },
    ];
    const output = await recoverStream(chunks);
    expect(typesOf(output)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_ERROR,
    ]);
    expect(reconstruct(output).text).toBe("Partial <thi");
  });

  test("continues the reasoning the prompt opened", async () => {
    const output = await recoverStream(
      adapterRun({
        deltas: ["Weigh both claims.</think>", "The claim fails."],
      }),
      { initialMode: TEXT_RECOVERY_MODE.reasoning },
    );
    expect(reconstruct(output)).toEqual({
      text: "The claim fails.",
      reasoning: "Weigh both claims.",
      calls: [],
    });
  });
});

const ANSWER_PARTS = [
  "Rent ",
  "is due.",
  "\n",
  " ",
  "<",
  "<think>Check the lease.</think>",
  "</think>",
  '<tool_call>\n{"name": "search_case_law", "arguments": {"query": "nájem"}}\n</tool_call>',
  '<function=search_case_law>{"query": "Mietrecht"}</function>',
  "<function=search_case_law>\n<parameter=query>\nlease\n</parameter>\n</function>",
  '<function=delete_matter>{"id": 1}</function>',
  "<tool_call> tags",
];

const answerText = fc
  .array(fc.constantFrom(...ANSWER_PARTS), { maxLength: 10 })
  .map((parts) => parts.join(""));

const splitAt = (text: string, cuts: readonly number[]): string[] => {
  const points = [
    ...new Set(cuts.map((cut) => cut % (text.length + 1))),
  ].toSorted((left, right) => left - right);
  return [...points, text.length].map((point, index) =>
    text.slice(index === 0 ? 0 : points[index - 1], point),
  );
};

describe("withTextRecovery (properties)", () => {
  test("chunking the assistant text never changes what a client rebuilds", async () => {
    await assertProperty(
      "chunking the assistant text never changes what a client rebuilds",
      fc.asyncProperty(
        answerText,
        fc.array(fc.nat(), { maxLength: 8 }),
        fc.array(fc.nat(), { maxLength: 8 }),
        async (text, firstCuts, secondCuts) => {
          const first = reconstruct(
            await recoverStream(
              adapterRun({ deltas: splitAt(text, firstCuts) }),
            ),
          );
          const second = reconstruct(
            await recoverStream(
              adapterRun({ deltas: splitAt(text, secondCuts) }),
            ),
          );
          expect(first).toEqual(second);
          const segments = recoverText(text, {
            initialMode: TEXT_RECOVERY_MODE.text,
            offeredTools: [searchCaseLaw],
          });
          expect(first).toEqual({
            text: segments
              .map((segment) => (segment.type === "text" ? segment.text : ""))
              .join(""),
            reasoning: segments
              .map((segment) =>
                segment.type === "reasoning" ? segment.text : "",
              )
              .join(""),
            calls: segments.flatMap((segment) =>
              segment.type === "tool-call"
                ? [{ name: segment.name, input: segment.arguments }]
                : [],
            ),
          });
        },
      ),
      { numRuns: 150 },
    );
  });
});
