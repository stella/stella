import { describe, expect, test } from "bun:test";

import {
  createTextRecovery,
  recoverText,
  TEXT_RECOVERY_MODE,
  TEXT_TOOL_CALL_FORMAT,
  TOOL_CALL_BLOCK_MAX_CHARS,
  WHITESPACE_RUN_MAX_CHARS,
} from "@/api/lib/openai-compatible/text-recovery";
import type {
  OfferedTool,
  RecoveredSegment,
  TextRecoveryMode,
  TextToolCallFormat,
} from "@/api/lib/openai-compatible/text-recovery";

const searchCaseLaw: OfferedTool = {
  name: "search_case_law",
  inputJsonSchema: {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "integer" },
      exact: { type: "boolean" },
    },
    required: ["query"],
  },
  accepts: (args) =>
    typeof args["query"] === "string" &&
    (args["limit"] === undefined || Number.isSafeInteger(args["limit"])) &&
    (args["exact"] === undefined || typeof args["exact"] === "boolean") &&
    Object.keys(args).every((key) => ["query", "limit", "exact"].includes(key)),
};

const recover = (
  text: string,
  initialMode: TextRecoveryMode = TEXT_RECOVERY_MODE.text,
) => recoverText(text, { initialMode, offeredTools: [searchCaseLaw] });

const searchCall = (
  format: TextToolCallFormat,
  args: Record<string, unknown>,
): RecoveredSegment => ({
  type: "tool-call",
  format,
  name: "search_case_law",
  arguments: args,
});

describe("tool calls written as text", () => {
  test("recovers a Hermes-style call after the model's preamble", () => {
    expect(
      recover(
        'Searching now.\n<tool_call>\n{"name": "search_case_law", "arguments": {"query": "nájemné", "limit": 5}}\n</tool_call>',
      ),
    ).toEqual([
      { type: "text", text: "Searching now.\n" },
      searchCall(TEXT_TOOL_CALL_FORMAT.hermesJson, {
        query: "nájemné",
        limit: 5,
      }),
    ]);
  });

  test("recovers a Llama 3.1 custom function call", () => {
    expect(
      recover(
        '<function=search_case_law>{"query": "Mietminderung"}</function>',
      ),
    ).toEqual([
      searchCall(TEXT_TOOL_CALL_FORMAT.llamaFunctionJson, {
        query: "Mietminderung",
      }),
    ]);
  });

  test("recovers a Qwen3-Coder call and types each parameter by the schema", () => {
    expect(
      recover(
        "<tool_call>\n<function=search_case_law>\n<parameter=query>\n§ 2235\n</parameter>\n<parameter=limit>\n10\n</parameter>\n<parameter=exact>\nTrue\n</parameter>\n</function>\n</tool_call>",
      ),
    ).toEqual([
      searchCall(TEXT_TOOL_CALL_FORMAT.qwen3CoderXml, {
        query: "§ 2235",
        limit: 10,
        exact: true,
      }),
    ]);
  });

  test("drops the whitespace between consecutive calls", () => {
    expect(
      recover(
        '<function=search_case_law>{"query": "a"}</function>\n\n<function=search_case_law>{"query": "b"}</function>\n',
      ),
    ).toEqual([
      searchCall(TEXT_TOOL_CALL_FORMAT.llamaFunctionJson, { query: "a" }),
      searchCall(TEXT_TOOL_CALL_FORMAT.llamaFunctionJson, { query: "b" }),
    ]);
  });

  test.each([
    [
      "a tool that was not offered",
      '<tool_call>\n{"name": "delete_matter", "arguments": {"id": 7}}\n</tool_call>',
    ],
    [
      "invalid JSON",
      '<tool_call>{"name": "search_case_law", "arguments": {"query": }</tool_call>',
    ],
    [
      "arguments that are not an object",
      '<tool_call>{"name": "search_case_law", "arguments": "{\\"query\\": \\"a\\"}"}</tool_call>',
    ],
    [
      "arguments the tool rejects",
      '<function=search_case_law>{"query": "a", "court": "NS"}</function>',
    ],
    [
      "a parameter that does not fit its type",
      "<function=search_case_law>\n<parameter=query>\na\n</parameter>\n<parameter=limit>\nten\n</parameter>\n</function>",
    ],
    [
      "a block that never closes",
      '<tool_call>{"name": "search_case_law", "arguments": {"query": "a"}}',
    ],
    ["a tag mentioned in prose", "Wrap calls in <tool_call> tags."],
  ])("keeps the exact text of %s", (_case, text) => {
    expect(recover(text)).toEqual([{ type: "text", text }]);
  });

  test("keeps think tags inside an unrecovered block as text", () => {
    const text =
      '<tool_call>{"name": "delete_matter", "arguments": {"note": "<think>"}}</tool_call>';
    expect(recover(text)).toEqual([{ type: "text", text }]);
  });
});

describe("inline reasoning", () => {
  test("moves a think block to reasoning", () => {
    expect(
      recover("<think>Check the limitation period.</think>It has lapsed."),
    ).toEqual([
      { type: "reasoning", text: "Check the limitation period." },
      { type: "text", text: "It has lapsed." },
    ]);
  });

  test("starts inside reasoning when the prompt opened the block", () => {
    const expected: RecoveredSegment[] = [
      { type: "reasoning", text: "Plan." },
      { type: "text", text: "Answer." },
    ];
    expect(
      recover("Plan.</think>Answer.", TEXT_RECOVERY_MODE.reasoning),
    ).toEqual(expected);
    expect(
      recover("<think>Plan.</think>Answer.", TEXT_RECOVERY_MODE.reasoning),
    ).toEqual(expected);
  });

  test("keeps a stray closing tag visible unless the reply starts in reasoning", () => {
    expect(recover("Answer.</think> More.")).toEqual([
      { type: "text", text: "Answer.</think> More." },
    ]);
    expect(
      recover(
        "Plan.</think>Answer.</think> More.",
        TEXT_RECOVERY_MODE.reasoning,
      ),
    ).toEqual([
      { type: "reasoning", text: "Plan." },
      { type: "text", text: "Answer. More." },
    ]);
  });

  test("keeps unclosed reasoning and tool markup inside it as reasoning", () => {
    expect(
      recover(
        '<think>Maybe <function=search_case_law>{"query": "a"}</function>',
      ),
    ).toEqual([
      {
        type: "reasoning",
        text: 'Maybe <function=search_case_law>{"query": "a"}</function>',
      },
    ]);
  });
});

describe("streaming", () => {
  test("holds back only what could still be a tag", () => {
    const recovery = createTextRecovery({
      initialMode: TEXT_RECOVERY_MODE.text,
      offeredTools: [searchCaseLaw],
    });
    expect(recovery.push("The court <th")).toEqual([
      { type: "text", text: "The court " },
    ]);
    expect(recovery.push("ink>why</th")).toEqual([
      { type: "reasoning", text: "why" },
    ]);
    expect(recovery.push("ink>held <")).toEqual([
      { type: "text", text: "held " },
    ]);
    expect(recovery.push("b>")).toEqual([{ type: "text", text: "<b>" }]);
    expect(recovery.end()).toEqual([]);
  });

  test("releases a tool-call tag once its body cannot be a call", () => {
    const recovery = createTextRecovery({
      initialMode: TEXT_RECOVERY_MODE.text,
      offeredTools: [searchCaseLaw],
    });
    expect(recovery.push("Use <tool_call>")).toEqual([
      { type: "text", text: "Use " },
    ]);
    expect(recovery.push(" tags")).toEqual([
      { type: "text", text: "<tool_call> tags" },
    ]);
  });

  test("emits a call when its closing tag arrives", () => {
    const recovery = createTextRecovery({
      initialMode: TEXT_RECOVERY_MODE.text,
      offeredTools: [searchCaseLaw],
    });
    expect(recovery.push('<function=search_case_law>{"query": ')).toEqual([]);
    expect(recovery.push('"a"}</func')).toEqual([]);
    expect(recovery.push("tion>")).toEqual([
      searchCall(TEXT_TOOL_CALL_FORMAT.llamaFunctionJson, { query: "a" }),
    ]);
  });
});

describe("bounded buffering", () => {
  const streamed = (
    chunks: readonly string[],
    offeredTools: readonly OfferedTool[] = [searchCaseLaw],
  ): RecoveredSegment[][] => {
    const recovery = createTextRecovery({
      initialMode: TEXT_RECOVERY_MODE.text,
      offeredTools,
    });
    return [...chunks.map((chunk) => recovery.push(chunk)), recovery.end()];
  };
  const textOf = (segments: readonly RecoveredSegment[]): string =>
    segments
      .map((segment) => (segment.type === "text" ? segment.text : ""))
      .join("");

  test("an unclosed tool call releases its text once it passes the cap", () => {
    const opener =
      '<tool_call>{"name": "search_case_law", "arguments": {"query": "';
    const filler = "a".repeat(1000);
    const chunks = [
      opener,
      ...Array.from(
        { length: Math.ceil(TOOL_CALL_BLOCK_MAX_CHARS / filler.length) + 2 },
        () => filler,
      ),
    ];
    const outputs = streamed(chunks);
    // Nothing is released while the call may still close within the cap ...
    const firstRelease = outputs.findIndex((output) => output.length > 0);
    expect(firstRelease).toBeGreaterThan(1);
    // ... and from then on each chunk comes out as it arrives.
    for (const output of outputs.slice(firstRelease + 1, -1)) {
      expect(textOf(output)).toBe(filler);
    }
    expect(textOf(outputs.flat())).toBe(chunks.join(""));
  });

  test("a call that closes past the cap stays text, whole or streamed", () => {
    const call = `<tool_call>{"name": "search_case_law", "arguments": {"query": "${"b".repeat(TOOL_CALL_BLOCK_MAX_CHARS)}"}}</tool_call> Done.`;
    expect(recover(call)).toEqual([{ type: "text", text: call }]);
    expect(textOf(streamed([call.slice(0, 100), call.slice(100)]).flat())).toBe(
      call,
    );
  });

  test("with no tools offered, text streams without being held for a tag", () => {
    const outputs = streamed(
      ["Write <tool_call", '>{"name": "x"', "} and <function=", "x> here."],
      [],
    );
    expect(outputs.map(textOf)).toEqual([
      "Write <tool_call",
      '>{"name": "x"',
      "} and <function=",
      "x> here.",
      "",
    ]);
  });

  test("a whitespace run is held only up to its cap", () => {
    const run = " ".repeat(WHITESPACE_RUN_MAX_CHARS + 1);
    const outputs = streamed(["Text.", run, "More."]);
    expect(textOf(outputs[1] ?? [])).toBe(run);
    const call = '<function=search_case_law>{"query": "a"}</function>';
    expect(recover(`${call}${run}`)).toEqual([
      searchCall(TEXT_TOOL_CALL_FORMAT.llamaFunctionJson, { query: "a" }),
      { type: "text", text: run },
    ]);
    expect(recover(`${call}   `)).toEqual([
      searchCall(TEXT_TOOL_CALL_FORMAT.llamaFunctionJson, { query: "a" }),
    ]);
  });
});
