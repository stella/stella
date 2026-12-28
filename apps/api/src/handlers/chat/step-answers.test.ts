import type { ToolCallPart } from "@tanstack/ai";
import { uiMessageToModelMessages } from "@tanstack/ai";
import { expect, test } from "bun:test";

import { TOOL_CALL_STEP_METADATA_KEY } from "@stll/api-contract/chat-tool-call-step";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import { answerCallsInTheirStep } from "./step-answers";
import type { ChatPart } from "./types";

for (const approved of [false, true]) {
  test(`a step answer preserves the SDK's ${approved ? "approval" : "denial"} outcome`, () => {
    const call = {
      type: "tool-call",
      id: "call-1",
      name: "delete_document",
      arguments: "{}",
      state: "approval-responded",
      approval: {
        id: engineApprovalId("call-1"),
        needsApproval: true,
        approved,
      },
    } as const satisfies ChatPart;
    const parts = [call, { type: "text", content: "Next step" }] as const;
    const answered = answerCallsInTheirStep(parts);
    expect(answered).toHaveLength(3);
    const answer = answered.at(1);
    expect(answer).toMatchObject({
      type: "tool-result",
      toolCallId: call.id,
      state: approved ? "complete" : "error",
      ...(approved ? {} : { outcome: "denied" }),
    });
    if (answer?.type !== "tool-result") {
      throw new TypeError("The call's step has no tool result");
    }
    expect(answer.outcome).toBe(approved ? undefined : "denied");
    expect(answerCallsInTheirStep(answered)).toBe(answered);

    const native = uiMessageToModelMessages({
      id: "assistant-1",
      role: "assistant",
      parts: [call],
    }).find((message) => message.role === "tool");
    const projected = uiMessageToModelMessages({
      id: "assistant-1",
      role: "assistant",
      parts: [...answered],
    }).find((message) => message.role === "tool");
    expect(projected).toEqual(native);
  });
}

for (const outcome of ["success", "denied", "cancelled"] as const) {
  test(`a stored ${outcome} result stays with its originating step`, () => {
    const call = (id: string) =>
      ({
        type: "tool-call",
        id,
        name: "delete_document",
        arguments: "{}",
        state: "input-complete",
        metadata: { [TOOL_CALL_STEP_METADATA_KEY]: id },
      }) as const satisfies ToolCallPart;
    const first = call("call-1");
    const second = call("call-2");
    const result = {
      type: "tool-result",
      toolCallId: first.id,
      content: "{}",
      state: outcome === "success" ? "complete" : "error",
      ...(outcome === "success" ? {} : { outcome }),
    } as const satisfies ChatPart;
    const parts = [first, second, result];
    const answered = answerCallsInTheirStep(parts);
    expect(answered).toEqual([first, result, second]);
    expect(answerCallsInTheirStep(answered)).toBe(answered);
    expect(parts).toEqual([first, second, result]);
  });
}

const mixedStep = [
  {
    type: "tool-call",
    id: "call-1",
    name: "delete_document",
    arguments: "{}",
    state: "approval-responded",
    approval: {
      id: engineApprovalId("call-1"),
      needsApproval: true,
      approved: true,
    },
  },
  {
    type: "tool-call",
    id: "call-2",
    name: "ask-user",
    arguments: "{}",
    state: "input-complete",
  },
  { type: "text", content: "Both are ready for you." },
] as const satisfies ChatPart[];

const typesOf = (parts: readonly ChatPart[]) =>
  parts.map((part) =>
    part.type === "tool-result" ? `result:${part.toolCallId}` : part.type,
  );

test("an answer joins its step's stored result behind the step's text", () => {
  const parts: ChatPart[] = [
    ...mixedStep,
    {
      type: "tool-result",
      toolCallId: "call-2",
      content: "{}",
      state: "complete",
    },
    { type: "text", content: "Next step" },
  ];
  const answered = answerCallsInTheirStep(parts);
  expect(typesOf(answered)).toEqual([
    "tool-call",
    "tool-call",
    "text",
    "result:call-2",
    "result:call-1",
    "text",
  ]);
  expect(answerCallsInTheirStep(answered)).toBe(answered);
});

test("text that ends a continued message stays with the step that waits", () => {
  // The SDK answers a step that ends the message after its last part.
  expect(answerCallsInTheirStep(mixedStep, "continued")).toBe(mixedStep);
  // The fixture must reach the fault: in an ended message the text may be a
  // later step's.
  expect(typesOf(answerCallsInTheirStep(mixedStep, "ended"))).toEqual([
    "tool-call",
    "tool-call",
    "result:call-1",
    "text",
  ]);
});
