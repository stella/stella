import { describe, expect, test } from "bun:test";

import { chatToolLabel } from "@stll/api-contract/chat-tool-activity";

import en from "@/i18n/langs/en.json" with { type: "json" };
import type { AnswerStep } from "@/state/chat-answer";

import { stepRowView } from "./answer-steps.logic";

const words = {
  notStarted: en.chat.toolCall.notStarted,
  subtitle: () => "npm test",
};

const localStep = (status: "done" | "failed" | "notStarted"): AnswerStep => ({
  type: "local",
  label: chatToolLabel("harness_native_tool"),
  titleKind: null,
  subtitle: null,
  status,
  contentCallId: null,
});

const toolStep = (status: "done" | "failed" | "notStarted"): AnswerStep => ({
  type: "tool",
  label: chatToolLabel("harness_native_tool"),
  status,
});

describe("a step's row", () => {
  test("a step its turn ended before it started says it did not run and reads muted, a tool's and a coding agent's alike", () => {
    for (const step of [toolStep("notStarted"), localStep("notStarted")]) {
      expect(stepRowView(step, words)).toEqual({
        detail: en.chat.toolCall.notStarted,
        muted: true,
      });
    }
  });

  test("a failed step reads muted, and a coding agent's says what it was about", () => {
    expect(stepRowView(toolStep("failed"), words)).toEqual({
      detail: null,
      muted: true,
    });
    expect(stepRowView(localStep("failed"), words)).toEqual({
      detail: "npm test",
      muted: true,
    });
  });

  test("a step that did its work reads plainly", () => {
    expect(stepRowView(toolStep("done"), words)).toEqual({
      detail: null,
      muted: false,
    });
    expect(stepRowView(localStep("done"), words)).toEqual({
      detail: "npm test",
      muted: false,
    });
  });
});
