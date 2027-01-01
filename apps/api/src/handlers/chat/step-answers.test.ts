import type { ToolCallPart } from "@tanstack/ai";
import { uiMessageToModelMessages } from "@tanstack/ai";
import { transformMessagesForReplay } from "@tanstack/ai/adapter-internals";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { TOOL_CALL_STEP_METADATA_KEY } from "@stll/api-contract/chat-tool-call-step";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { assertProperty } from "@stll/property-testing";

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

/** The results a provider request holds for each call, in its order. */
const resultsSentFor = (
  parts: readonly ChatPart[],
  progress?: Parameters<typeof answerCallsInTheirStep>[1],
) => {
  const { messages } = transformMessagesForReplay(
    uiMessageToModelMessages({
      id: "assistant-1",
      parts: [...answerCallsInTheirStep(parts, progress)],
      role: "assistant",
    }),
  );
  return messages.flatMap(({ content, role, toolCallId }) =>
    role === "tool" ? [{ content, toolCallId }] : [],
  );
};

/** Each of `expected` is sent, and nothing else, in whichever order. */
const expectSentOnce = (
  parts: readonly ChatPart[],
  expected: ReturnType<typeof resultsSentFor>,
  progress?: Parameters<typeof answerCallsInTheirStep>[1],
) => {
  const sent = resultsSentFor(parts, progress);
  expect(sent).toHaveLength(expected.length);
  expect(sent).toEqual(expect.arrayContaining(expected));
};

const finishedCall = (id: string) =>
  ({
    arguments: "{}",
    id,
    name: "list_templates",
    output: { of: id },
    state: "complete",
    type: "tool-call",
  }) as const satisfies ChatPart;

const failedCall = (id: string) =>
  ({
    ...finishedCall(id),
    output: { error: `${id} did not finish` },
    state: "error",
  }) as const satisfies ChatPart;

/** A call the member allowed, which is still to run. */
const allowedCall = (id: string) =>
  ({
    approval: { approved: true, id: engineApprovalId(id), needsApproval: true },
    arguments: "{}",
    id,
    name: "delete_document",
    state: "approval-responded",
    type: "tool-call",
  }) as const satisfies ChatPart;

const finishedResult = (toolCallId: string) =>
  ({
    content: JSON.stringify({ of: toolCallId }),
    state: "complete",
    toolCallId,
    type: "tool-result",
  }) as const satisfies ChatPart;

const failedResult = (toolCallId: string) =>
  ({
    content: JSON.stringify({ error: `${toolCallId} did not finish` }),
    error: `${toolCallId} did not finish`,
    state: "error",
    toolCallId,
    type: "tool-result",
  }) as const satisfies ChatPart;

test("a result stored behind a later call of its step answers its call", () => {
  // How a step is stored whose first call finished and whose others were
  // closed when the turn ended.
  const parts = [
    finishedCall("plain"),
    failedCall("first"),
    failedResult("first"),
    failedCall("second"),
    failedResult("second"),
    finishedResult("plain"),
  ];
  expectSentOnce(parts, [
    { content: failedResult("first").content, toolCallId: "first" },
    { content: finishedResult("plain").content, toolCallId: "plain" },
    { content: failedResult("second").content, toolCallId: "second" },
  ]);
});

test("a finished result answers its call before an error does", () => {
  expect(
    resultsSentFor([
      finishedCall("plain"),
      failedResult("plain"),
      finishedResult("plain"),
    ]),
  ).toEqual([
    { content: finishedResult("plain").content, toolCallId: "plain" },
  ]);
});

const CALLS = {
  allowed: allowedCall,
  failed: failedCall,
  finished: finishedCall,
};
const RESULTS = { failed: failedResult, finished: finishedResult };

test("a provider request answers every call once, in any stored order", async () => {
  /** Of one call: how it ended, its step, and the results stored for it. */
  const callArbitrary = fc.record({
    ended: fc.constantFrom("finished", "failed", "allowed"),
    results: fc.constantFrom("one", "none", "error-as-well"),
    startsStep: fc.boolean(),
    text: fc.boolean(),
  });
  await assertProperty(
    "a provider request answers every call once, in any stored order",
    fc.property(
      fc.array(callArbitrary, { minLength: 1, maxLength: 4 }).chain((calls) =>
        fc.record({
          calls: fc.constant(calls),
          /** Where each result is stored among the other parts. */
          places: fc.array(fc.nat({ max: 12 }), {
            minLength: calls.length * 2,
            maxLength: calls.length * 2,
          }),
          namesSteps: fc.boolean(),
          progress: fc.constantFrom("ended", "continued"),
          /** Where text of the step is stored among them. */
          texts: fc.array(fc.nat({ max: 12 }), { maxLength: 2 }),
        }),
      ),
      ({ calls, namesSteps, places, progress, texts }) => {
        let step = 0;
        const parts: ChatPart[] = calls.flatMap(
          ({ ended, startsStep, text }, index): ChatPart[] => {
            const id = `call-${index}`;
            step = startsStep ? index : step;
            const call = CALLS[ended](id);
            return [
              ...(text ? [{ content: "And", type: "text" } as const] : []),
              namesSteps
                ? {
                    ...call,
                    metadata: { [TOOL_CALL_STEP_METADATA_KEY]: `step-${step}` },
                  }
                : call,
            ];
          },
        );
        const expected = calls.flatMap(({ ended }, index) => {
          const id = `call-${index}`;
          // The SDK's own answer to a call that is still to run.
          return ended === "allowed"
            ? resultsSentFor([allowedCall(id)])
            : [{ content: RESULTS[ended](id).content, toolCallId: id }];
        });
        expect(expected).toHaveLength(calls.length);
        for (const [index, { ended, results }] of calls.entries()) {
          const id = `call-${index}`;
          if (results === "none" || ended === "allowed") {
            continue;
          }
          parts.splice(places[index * 2] ?? 0, 0, RESULTS[ended](id));
          if (results === "error-as-well") {
            parts.splice(places[index * 2 + 1] ?? 0, 0, failedResult(id));
          }
        }
        for (const place of texts) {
          parts.splice(place, 0, { content: "And", type: "text" });
        }

        expectSentOnce(parts, expected, progress);
        // The engine writes this for a call that a request leaves unanswered.
        expect(JSON.stringify(resultsSentFor(parts, progress))).not.toContain(
          "No result provided",
        );
        const answered = answerCallsInTheirStep(parts, progress);
        expect(answerCallsInTheirStep(answered, progress)).toEqual(answered);
      },
    ),
  );
});
