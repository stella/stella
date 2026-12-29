import { convertMessagesToModelMessages } from "@tanstack/ai";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { CHAT_APPROVED_CALL_ENDED_ERROR } from "@stll/api-contract/chat-approved-call";
import type { ApprovedCallStart } from "@stll/api-contract/chat-approved-call";
import { isDeclinedChatToolCall } from "@stll/api-contract/chat-declined-call";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import {
  declineToolCall,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import {
  closeStoppedCalls,
  errorToolResult,
  findDroppedParts,
  findUnsettledStoredToolCalls,
  findUnsettledToolCallsForOutcome,
  NO_UNSTARTED_APPROVALS,
  settleHistoryForRun,
  settleOpenToolCallsForOutcome,
  UNRESOLVED_CALL_ERROR,
} from "@/api/handlers/chat/chat-turn-settlement";
import type { StoppedOutcome } from "@/api/handlers/chat/chat-turn-settlement";
import { answerHistoryCallsInTheirStep } from "@/api/handlers/chat/step-answers";
import type {
  ChatMessage,
  ChatPart,
  ChatTurnOutcome,
} from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { CHAT_ORACLE, violationsOf } from "@/api/tests/helpers/chat-oracles";
import { findTranscriptProblems } from "@/api/tests/helpers/provider-request-transcript";

type ToolCallPart = Extract<ChatPart, { type: "tool-call" }>;
type ToolCallState = ToolCallPart["state"];

// An external MCP tool: its parts carry the approval an approval-gated call
// records.
const call = (
  id: string,
  fields: {
    approval?: { approved?: boolean; id: string; needsApproval: boolean };
    metadata?: Record<string, unknown>;
    output?: unknown;
    state: ToolCallState;
  },
): ToolCallPart => ({
  arguments: '{"name":"NDA"}',
  id,
  input: { name: "NDA" },
  name: "mcp__external__delete",
  type: "tool-call",
  ...fields,
});

const approvedWithoutOutput = call("approved", {
  approval: {
    approved: true,
    id: engineApprovalId("approved"),
    needsApproval: true,
  },
  state: "approval-responded",
});
const denied = call("denied", {
  approval: {
    approved: false,
    id: engineApprovalId("denied"),
    needsApproval: true,
  },
  state: "approval-responded",
});
const pendingApproval = call("pending", {
  approval: { id: engineApprovalId("pending"), needsApproval: true },
  state: "approval-requested",
});
const streaming = call("streaming", { state: "input-streaming" });
const completed = call("completed", { output: {}, state: "complete" });
const failed = call("failed", { state: "error" });

const openIds = (outcome: ChatTurnOutcome["type"], parts: ChatPart[]) =>
  findUnsettledToolCallsForOutcome({ outcome, parts }).map(
    ({ toolCallId }) => toolCallId,
  );

describe("tool calls a settled turn may leave open", () => {
  test("a completed turn leaves none: an approved call without its result is reported", () => {
    expect(
      openIds("completed", [
        { content: "Done.", type: "text" },
        completed,
        failed,
        denied,
        approvedWithoutOutput,
        streaming,
      ]),
    ).toEqual(["approved", "streaming"]);
  });

  test("a turn awaiting the user leaves only what the user can answer", () => {
    expect(
      openIds("awaiting-user", [
        completed,
        pendingApproval,
        approvedWithoutOutput,
        streaming,
      ]),
    ).toEqual(["approved", "streaming"]);
  });

  test("a turn awaiting the user leaves an approved client call owed its result", () => {
    const executedBy = (executor: "client" | "server") =>
      call(`approved-${executor}`, {
        approval: {
          approved: true,
          id: engineApprovalId(`approved-${executor}`),
          needsApproval: true,
        },
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: executor },
        state: "approval-responded",
      });
    const parts = [executedBy("client"), executedBy("server")];

    expect(openIds("awaiting-user", parts)).toEqual(["approved-server"]);
    expect(openIds("completed", parts)).toEqual([
      "approved-client",
      "approved-server",
    ]);
  });

  test.each(["cancelled", "failed", "interrupted"] as const)(
    "a %s turn may stop on any call, an approved one that was running included",
    (outcome) => {
      expect(
        openIds(outcome, [approvedWithoutOutput, streaming, pendingApproval]),
      ).toEqual([]);
    },
  );
});

describe("parts a continuation may not drop", () => {
  const text = { content: "Deleted.", type: "text" } satisfies ChatPart;

  test("settling a call in place and adding text drops nothing", () => {
    expect(
      findDroppedParts({
        continued: [approvedWithoutOutput],
        stored: [call("approved", { output: {}, state: "complete" }), text],
      }),
    ).toBeNull();
  });

  test("a stored message missing an earlier call reports it", () => {
    expect(
      findDroppedParts({ continued: [completed, failed], stored: [completed] }),
    ).toEqual({
      droppedToolCallIds: ["failed"],
      partCountDrop: 1,
    });
  });

  test("a stored message shorter than the one it continued reports the drop", () => {
    expect(
      findDroppedParts({ continued: [text, completed], stored: [completed] }),
    ).toEqual({
      droppedToolCallIds: [],
      partCountDrop: 1,
    });
  });
});

describe("settling the calls a turn left open", () => {
  const endedAs = (start: ApprovedCallStart) =>
    [
      call("approved", {
        approval: {
          approved: true,
          id: engineApprovalId("approved"),
          needsApproval: true,
        },
        output: {
          ended: start,
          error: CHAT_APPROVED_CALL_ENDED_ERROR[start],
        },
        state: "error",
      }),
      errorToolResult("approved", CHAT_APPROVED_CALL_ENDED_ERROR[start]),
    ] satisfies ChatPart[];

  // A call in every state a run can leave one in, so a new state is covered.
  const callIn = {
    "approval-requested": pendingApproval,
    "approval-responded": approvedWithoutOutput,
    "awaiting-input": call("awaiting", { state: "awaiting-input" }),
    complete: completed,
    error: failed,
    "input-complete": call("whole", { state: "input-complete" }),
    "input-streaming": streaming,
  } as const satisfies Record<ToolCallState, ToolCallPart>;

  test.each(["completed", "paused"] as const)(
    "a %s turn keeps no call open, whatever state its run left it in",
    (outcome) => {
      const said = { content: "Here is", type: "text" } satisfies ChatPart;
      const settled = settleOpenToolCallsForOutcome({
        outcome,
        parts: [...Object.values(callIn), said],
        unstarted: NO_UNSTARTED_APPROVALS,
      });

      expect(openIds(outcome, settled)).toEqual([]);
      const closed = ["pending", "awaiting", "whole", "streaming"];
      for (const id of closed) {
        const part = settled.find(
          (each) => each.type === "tool-call" && each.id === id,
        );
        expect(part).toMatchObject({
          input: { name: "NDA" },
          output: { error: UNRESOLVED_CALL_ERROR },
          state: "error",
        });
        expect(part).not.toHaveProperty("approval");
      }
      expect(settled.slice(settled.indexOf(said) + 1)).toEqual(
        closed.map((id) => errorToolResult(id, UNRESOLVED_CALL_ERROR)),
      );
      // Settling a settled message changes nothing.
      expect(
        settleOpenToolCallsForOutcome({
          outcome,
          parts: settled,
          unstarted: NO_UNSTARTED_APPROVALS,
        }),
      ).toEqual(settled);
    },
  );

  test.each(["cancelled", "failed", "interrupted"] as const)(
    "a %s turn turns an approved call without its result into a stored error that it may have run",
    (outcome) => {
      const settled = settleOpenToolCallsForOutcome({
        outcome,
        parts: [approvedWithoutOutput, streaming],
        unstarted: NO_UNSTARTED_APPROVALS,
      });

      expect(settled).toEqual([...endedAs("may-have-started"), streaming]);
      expect(openIds(outcome, settled)).not.toContain("approved");
    },
  );

  test.each(["cancelled", "completed", "failed", "interrupted"] as const)(
    "a %s turn stores an approved call its run never started as not run, and only that one",
    (outcome) => {
      const other = call("other", {
        approval: {
          approved: true,
          id: engineApprovalId("other"),
          needsApproval: true,
        },
        state: "approval-responded",
      });
      const settled = settleOpenToolCallsForOutcome({
        outcome,
        parts: [approvedWithoutOutput, other],
        unstarted: new Set(["approval_approved"]),
      });

      expect(settled.slice(0, 2)).toEqual(endedAs("not-started"));
      expect(settled.slice(2)).toEqual([
        call("other", {
          approval: {
            approved: true,
            id: engineApprovalId("other"),
            needsApproval: true,
          },
          output: {
            ended: "may-have-started",
            error: CHAT_APPROVED_CALL_ENDED_ERROR["may-have-started"],
          },
          state: "error",
        }),
        errorToolResult(
          "other",
          CHAT_APPROVED_CALL_ENDED_ERROR["may-have-started"],
        ),
      ]);
      expect(openIds(outcome, settled)).toEqual([]);
    },
  );

  test("an approved call the page ran keeps what it returned, even when its run never started", () => {
    // A browser-run call holds its result on the call itself, so a run that
    // ended before production never says it did not run.
    const ranInBrowser = call("approved", {
      approval: {
        approved: true,
        id: engineApprovalId("approved"),
        needsApproval: true,
      },
      output: { saved: true },
      state: "approval-responded",
    });
    expect(
      settleOpenToolCallsForOutcome({
        outcome: "failed",
        parts: [ranInBrowser],
        unstarted: new Set(["approval_approved"]),
      }),
    ).toEqual([ranInBrowser]);
  });

  test("a turn awaiting the user keeps an approved call the engine held back", () => {
    const parts = [approvedWithoutOutput, pendingApproval];

    expect(
      settleOpenToolCallsForOutcome({
        outcome: "awaiting-user",
        parts,
        unstarted: new Set(["approval_approved"]),
      }),
    ).toEqual(parts);
  });

  test("calls with a result, a stored error, or a denial stay as they are", () => {
    const resultPart = {
      content: "{}",
      state: "complete",
      toolCallId: "resulted",
      type: "tool-result",
    } satisfies ChatPart;
    const parts = [
      completed,
      failed,
      denied,
      call("resulted", {
        approval: {
          approved: true,
          id: engineApprovalId("resulted"),
          needsApproval: true,
        },
        state: "approval-responded",
      }),
      resultPart,
    ];

    expect(
      settleOpenToolCallsForOutcome({
        outcome: "failed",
        parts,
        unstarted: new Set(["approval_resulted"]),
      }),
    ).toEqual(parts);
  });
});

describe("the stored message of a stopped turn", () => {
  // Every state a run can leave a call in, so a new one must be decided.
  const leftByRun = {
    "approval-requested": pendingApproval,
    "approval-responded": approvedWithoutOutput,
    "awaiting-input": call("awaiting", { state: "awaiting-input" }),
    complete: completed,
    error: failed,
    "input-complete": call("server-call", { state: "input-complete" }),
    "input-streaming": streaming,
  } as const satisfies Record<ToolCallState, ToolCallPart>;
  const produced = toPersistableChatMessage({
    id: toSafeId<"chatMessage">("01a0e22c-ba01-7525-803d-b57dcb87e6fb"),
    parts: Object.values(leftByRun),
    role: "assistant",
  });

  const stoppedOutcomes = {
    cancelled: "cancelled",
    failed: "failed",
    interrupted: "interrupted",
  } as const satisfies { [TType in StoppedOutcome["type"]]: TType };

  test.each(Object.values(stoppedOutcomes))(
    "a %s turn stores no call the stored rule leaves open",
    (outcome) => {
      // The fixture must reach the fault: the run left calls open.
      expect(
        findUnsettledStoredToolCalls({
          outcome: "completed",
          parts: produced.parts,
        }),
      ).not.toEqual([]);

      expect(
        findUnsettledStoredToolCalls({
          outcome,
          parts: closeStoppedCalls(produced, NO_UNSTARTED_APPROVALS).parts,
        }),
      ).toEqual([]);
    },
  );
});

const assistant = (id: string, parts: ChatPart[]): ChatMessage => ({
  id,
  parts,
  role: "assistant",
});

describe("the history a run hands the engine", () => {
  test("only the resumed message keeps its approved calls open", () => {
    const earlier = assistant("earlier", [approvedWithoutOutput]);
    const resumed = assistant("resumed", [approvedWithoutOutput]);

    const history = settleHistoryForRun({
      messages: [earlier, resumed],
      resumedMessageId: "resumed",
    });

    expect(history.map(({ parts }) => parts.length)).toEqual([2, 1]);
    expect(history[1]).toBe(resumed);
  });

  test("a new user turn resumes nothing", () => {
    const history = settleHistoryForRun({
      messages: [assistant("earlier", [approvedWithoutOutput])],
      resumedMessageId: undefined,
    });

    expect(history[0]?.parts.map(({ type }) => type)).toEqual([
      "tool-call",
      "tool-result",
    ]);
  });

  // A superseded turn stores its client call as an error without a result,
  // and a stopped turn may leave an input-complete call or an approval request
  // open. The pre-SDK context and provider-history boundaries need an explicit
  // result for each. Every state is listed so a new one must choose.
  const unresolvedResult = (toolCallId: string): ChatPart =>
    errorToolResult(toolCallId, UNRESOLVED_CALL_ERROR);
  const openCallByState = {
    "approval-requested": pendingApproval,
    "approval-responded": denied,
    "awaiting-input": call("awaiting", { state: "awaiting-input" }),
    complete: completed,
    error: failed,
    "input-complete": call("awaiting-client", { state: "input-complete" }),
    "input-streaming": streaming,
  } as const satisfies Record<ToolCallState, ToolCallPart>;
  const closedForEngine = {
    "approval-requested": true,
    "approval-responded": false,
    "awaiting-input": false,
    complete: false,
    error: true,
    "input-complete": true,
    "input-streaming": false,
  } as const satisfies Record<ToolCallState, boolean>;

  for (const part of Object.values(openCallByState)) {
    test(`an unanswered ${part.state} call on an earlier message has its required closing result`, () => {
      const history = settleHistoryForRun({
        messages: [assistant("earlier", [part])],
        resumedMessageId: undefined,
      });

      expect(history[0]?.parts).toEqual(
        closedForEngine[part.state]
          ? [part, unresolvedResult(part.id)]
          : [part],
      );
    });
  }

  for (const part of Object.values(openCallByState)) {
    const isFailed = part.state === "error";
    test(`the resumed message's ${part.state} call ${isFailed ? "is handed on with no input when its arguments are no JSON object" : "keeps its arguments"}`, () => {
      for (const text of ['{"name":"ND', '["NDA"]', '"NDA"', ""]) {
        const resumed = assistant("resumed", [{ ...part, arguments: text }]);
        const [settled] = settleHistoryForRun({
          messages: [resumed],
          resumedMessageId: "resumed",
        });
        if (isFailed) {
          expect(settled?.parts).toEqual([{ ...part, arguments: "{}" }]);
        } else {
          expect(settled).toBe(resumed);
        }
      }
    });
  }

  test("the resumed message's failed call keeps arguments that are a JSON object", () => {
    const resumed = assistant("resumed", [
      { ...openCallByState.error, arguments: '{"name":"NDA"}' },
    ]);
    const [settled] = settleHistoryForRun({
      messages: [resumed],
      resumedMessageId: "resumed",
    });
    expect(settled).toBe(resumed);
  });

  test("leaves the resumed message's open client call and stored results alone", () => {
    const storedError = {
      content: JSON.stringify({ error: "boom" }),
      error: "boom",
      state: "error",
      toolCallId: "failed",
      type: "tool-result",
    } satisfies ChatPart;
    const earlier = assistant("earlier", [failed, storedError, completed]);
    const resumed = assistant("resumed", [
      call("awaiting-client", { state: "input-complete" }),
    ]);

    const history = settleHistoryForRun({
      messages: [earlier, resumed],
      resumedMessageId: "resumed",
    });

    expect(history[0]?.parts).toEqual(earlier.parts);
    expect(history[1]).toBe(resumed);
  });
});

// The engine turns an assistant message into one model message per step, and
// answers a denial at the end of the message. The history a run dispatches
// (settled, then answered in its steps for the provider) must still come out
// with every call answered right after the message making it, so these
// convert it with the engine's own conversion and hold the result to the
// provider transcript check.
describe("the settled history the engine converts", () => {
  const approval = (id: string, approved?: boolean) =>
    call(id, {
      approval: {
        ...(approved === undefined ? {} : { approved }),
        id: engineApprovalId(id),
        needsApproval: true,
      },
      state:
        approved === undefined ? "approval-requested" : "approval-responded",
    });
  const question = call("question", { state: "error" });
  const stored = (toolCallId: string) =>
    ({
      content: "{}",
      state: "complete",
      toolCallId,
      type: "tool-result",
    }) satisfies ChatPart;

  const modelRequest = (parts: ChatPart[]) => {
    const [message] = answerHistoryCallsInTheirStep(
      settleHistoryForRun({
        messages: [assistant("earlier", parts)],
        resumedMessageId: undefined,
      }),
    );
    if (message === undefined) {
      return panic("The history lost its message");
    }
    return {
      earlierSteps: [],
      format: "model-messages" as const,
      messages: convertMessagesToModelMessages([
        {
          id: "user-1",
          parts: [{ content: "Draft", type: "text" }],
          role: "user",
        },
        message,
        {
          id: "user-2",
          parts: [{ content: "Next", type: "text" }],
          role: "user",
        },
      ]),
    };
  };

  // A stop while a call's input streams stores the call with the text that
  // had arrived. What the provider is handed must still be a call: a JSON
  // object as its arguments, answered by the result that says it never ran.
  test.each(["", '{"name": "N'])(
    "a call cut off with arguments %p reaches the engine with no input",
    (partial) => {
      const cutOff = {
        arguments: partial,
        id: "cut-off",
        name: "mcp__external__delete",
        state: "input-streaming",
        type: "tool-call",
      } satisfies ChatPart;
      const storedCall =
        closeStoppedCalls(
          toPersistableChatMessage({
            id: toSafeId<"chatMessage">("01a0e22c-ba01-7525-803d-b57dcb87e6fc"),
            parts: [cutOff],
            role: "assistant",
          }),
          NO_UNSTARTED_APPROVALS,
        ).parts[0] ?? panic("The cut-short message lost its call");
      // The stored call keeps the partial text: the fixture reaches the fault.
      expect(storedCall).toMatchObject({ arguments: partial, state: "error" });

      const request = modelRequest([storedCall]);
      expect(findTranscriptProblems(request)).toEqual([]);
      expect(
        request.messages.flatMap(({ toolCalls }) =>
          (toolCalls ?? []).map(({ function: { arguments: text } }) => text),
        ),
      ).toEqual(["{}"]);
    },
  );

  test("a batch with an unanswered call keeps its calls in one step", () => {
    const parts = [approval("first", false), question, approval("last", false)];
    const history = settleHistoryForRun({
      messages: [assistant("earlier", parts)],
      resumedMessageId: undefined,
    });

    const violations = violationsOf(
      CHAT_ORACLE.providerTranscriptSettled,
      findTranscriptProblems(modelRequest(parts)),
    );
    if (violations.length > 0) {
      panic(`The settled history is unbalanced: ${JSON.stringify(violations)}`);
    }
    expect(history[0]?.parts).toEqual([
      ...parts,
      errorToolResult("question", UNRESOLVED_CALL_ERROR),
    ]);
  });

  test("a denial in a step the message goes on past is answered in that step of the provider's copy", () => {
    const parts = [
      approval("denied", false),
      approval("approved", true),
      stored("approved"),
      completed,
      stored("completed"),
      { content: "Done.", type: "text" },
    ] satisfies ChatPart[];
    const history = settleHistoryForRun({
      messages: [assistant("earlier", parts)],
      resumedMessageId: undefined,
    });

    // The stored parts stay as they are: only the provider's copy moves the
    // denial's answer into its step, so every request answers it the same way.
    expect(history[0]?.parts).toEqual(parts);
    expect(findTranscriptProblems(modelRequest(parts))).toEqual([]);
  });

  // An approval nobody can answer any more is declined, and stored as the
  // engine stores a call the user declined: one shape for every reader.
  test("a cut-short turn stores its open approvals declined in the engine's shape", () => {
    const intro = {
      content: "Deleting both.",
      type: "text",
    } satisfies ChatPart;
    const parts = [
      intro,
      approval("first"),
      approval("second"),
      completed,
      stored("completed"),
    ] satisfies ChatPart[];
    const closed = closeStoppedCalls(
      toPersistableChatMessage({
        id: toSafeId<"chatMessage">("01a0e22c-ba01-7525-803d-b57dcb87e6fd"),
        parts,
        role: "assistant",
      }),
      NO_UNSTARTED_APPROVALS,
    ).parts;

    const declined = ["first", "second"].map((id) => {
      const pending = approval(id);
      if (!("approval" in pending)) {
        return panic("The fixture's approval carries its approval");
      }
      return declineToolCall(pending, pending.approval);
    });
    // The stored parts keep their order; the denials' results follow them,
    // where the engine appends the results it stores.
    expect(closed).toEqual([
      intro,
      ...declined.map(({ call: declinedCall }) => declinedCall),
      completed,
      stored("completed"),
      ...declined.map(({ result }) => result),
    ]);
    expect(
      closed.filter(
        (part) => part.type === "tool-call" && isDeclinedChatToolCall(part),
      ),
    ).toHaveLength(2);
    expect(
      findUnsettledStoredToolCalls({ outcome: "cancelled", parts: closed }),
    ).toEqual([]);
    // The provider is handed both calls answered in their own step.
    expect(findTranscriptProblems(modelRequest(closed))).toEqual([]);
  });

  test("a denial in the message's last step is left to the engine", () => {
    const parts = [
      completed,
      stored("completed"),
      approval("denied", false),
      approval("approved", true),
      stored("approved"),
    ] satisfies ChatPart[];

    expect(
      settleHistoryForRun({
        messages: [assistant("earlier", parts)],
        resumedMessageId: undefined,
      })[0]?.parts,
    ).toEqual(parts);
    expect(findTranscriptProblems(modelRequest(parts))).toEqual([]);
  });
});
