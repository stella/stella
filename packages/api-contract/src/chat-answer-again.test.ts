import { describe, expect, test } from "bun:test";

import { partsUntilAnswered } from "./chat-answer-again";
import { TOOL_CALL_STEP_METADATA_KEY } from "./chat-tool-call-step";

const text = (content: string) => ({ content, type: "text" });
const call = (id: string, step?: string) => ({
  id,
  ...(step === undefined
    ? {}
    : { metadata: { [TOOL_CALL_STEP_METADATA_KEY]: step } }),
  type: "tool-call",
});
const result = (toolCallId: string) => ({ toolCallId, type: "tool-result" });

describe("what stays of a message when its question is answered again", () => {
  const twoQuestions = [
    text("I need two details."),
    call("side", "step-1"),
    result("side"),
    text("Thank you."),
    call("law", "step-2"),
    result("law"),
    text("Here is the draft."),
  ];

  test("the first question drops the second one and the reply", () => {
    expect(partsUntilAnswered(twoQuestions, "side")).toEqual([
      text("I need two details."),
      call("side", "step-1"),
    ]);
  });

  test("the last question keeps the one before it, answered", () => {
    expect(partsUntilAnswered(twoQuestions, "law")).toEqual(
      twoQuestions.slice(0, 5),
    );
  });

  test("other calls of the asking step stay with their results, wherever stored", () => {
    expect(
      partsUntilAnswered(
        [
          call("search", "step-1"),
          call("side", "step-1"),
          call("templates", "step-1"),
          result("templates"),
          call("law", "step-2"),
          result("law"),
          text("Here is the draft."),
          result("search"),
          result("side"),
        ],
        "side",
      ),
    ).toEqual([
      call("search", "step-1"),
      call("side", "step-1"),
      call("templates", "step-1"),
      result("templates"),
      result("search"),
    ]);
  });

  test("calls that name no step are one step while they stand in a row", () => {
    const parts = [
      call("search"),
      call("side"),
      call("templates"),
      result("search"),
      result("side"),
      result("templates"),
      call("law"),
      result("law"),
    ];
    expect(partsUntilAnswered(parts, "side")).toEqual([
      call("search"),
      call("side"),
      call("templates"),
      result("search"),
      result("templates"),
    ]);
  });

  test("a call that names no step ends where a named step begins", () => {
    expect(
      partsUntilAnswered(
        [call("side"), call("law", "step-2"), result("side")],
        "side",
      ),
    ).toEqual([call("side")]);
  });

  test("a question the message did not ask itself is not cut from it", () => {
    const parts = [
      {
        parts: [call("side", "step-1")],
        toolCallId: "spawn",
        type: "subagent",
      },
    ];
    expect(partsUntilAnswered(parts, "side")).toBeNull();
    expect(partsUntilAnswered(twoQuestions, "elsewhere")).toBeNull();
  });
});
