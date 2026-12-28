import type { ToolCallState } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import {
  APPROVED_CALL_STARTS,
  approvedCallEndingOf,
  endedApprovedCallOutput,
} from "./chat-approved-call";
import {
  CHAT_TOOL_DECLINED_ERROR,
  isDeclinedChatToolCall,
} from "./chat-declined-call";
import {
  CHAT_RESUME_LIMITS,
  formatCommittedInterruptsHeader,
  parseCommittedInterruptsHeader,
  parseTurnLevelHeader,
} from "./chat-response-headers";
import { DESKTOP_RUNNER_APPROVAL_MODES } from "./desktop-runner-stored";
import { engineApprovalId } from "./tests/engine-approval-id";

// Every state a call can be read in. Typed against the engine's state union,
// so a state the engine adds must be listed here before this compiles.
const TOOL_CALL_STATES = {
  "approval-requested": true,
  "approval-responded": true,
  "awaiting-input": true,
  complete: true,
  error: true,
  "input-complete": true,
  "input-streaming": true,
} as const satisfies Record<ToolCallState, true>;

const states = Object.keys(TOOL_CALL_STATES);

const callIn = (state: string, approved?: boolean) => ({
  approval: {
    id: engineApprovalId("call-1"),
    needsApproval: true,
    ...(approved === undefined ? {} : { approved }),
  },
  id: "call-1",
  state,
  type: "tool-call",
});

describe("a declined chat tool call", () => {
  test("is the user's denial, in every state a call is read in", () => {
    for (const state of states) {
      expect(isDeclinedChatToolCall(callIn(state, false))).toBe(true);
    }
  });

  test("is not an approval, an unanswered call or a call without one", () => {
    for (const state of states) {
      expect(isDeclinedChatToolCall(callIn(state, true))).toBe(false);
      expect(isDeclinedChatToolCall(callIn(state))).toBe(false);
      const withoutApproval = { state, type: "tool-call" };
      expect(isDeclinedChatToolCall(withoutApproval)).toBe(false);
    }
  });

  test("reads the shape a denial is stored in and the shape threads stored before it", () => {
    // As the engine writes a denial, and as `declineToolCall` stores one.
    const stored = {
      ...callIn("error", false),
      output: { error: CHAT_TOOL_DECLINED_ERROR },
    };
    // As threads stored before declined calls settled as errors keep them.
    const earlier = callIn("approval-responded", false);
    expect([stored, earlier].map(isDeclinedChatToolCall)).toEqual([true, true]);
  });

  test("is only ever a tool call", () => {
    expect(
      isDeclinedChatToolCall({
        approval: { approved: false },
        type: "tool-result",
      }),
    ).toBe(false);
  });
});

describe("the interrupts a refused continuation names as kept", () => {
  const resumed = new Set(["approval_a,1", "client_tool_b"]);

  test("are the ones the request resumed, read back as written", () => {
    expect(
      parseCommittedInterruptsHeader(
        formatCommittedInterruptsHeader(["approval_a,1", "client_tool_b"]),
        resumed,
      ),
    ).toEqual(["approval_a,1", "client_tool_b"]);
  });

  test("leave out an id the request did not resume", () => {
    expect(
      parseCommittedInterruptsHeader(
        formatCommittedInterruptsHeader(["client_tool_b", "approval_other"]),
        resumed,
      ),
    ).toEqual(["client_tool_b"]);
  });

  test.each([
    { case: "absent", value: null },
    { case: "empty", value: "" },
    { case: "an empty id", value: "client_tool_b," },
    { case: "an unreadable id", value: "client_tool_b,%E0%A4%A" },
    {
      case: "more ids than a continuation may resume",
      value: Array.from(
        { length: CHAT_RESUME_LIMITS.interruptsMax + 1 },
        () => "client_tool_b",
      ).join(","),
    },
    {
      case: "an id longer than a continuation may name",
      value: `client_tool_b,${"x".repeat(CHAT_RESUME_LIMITS.interruptIdMaxLength + 1)}`,
    },
  ])("are none for a value that is $case", ({ value }) => {
    expect(parseCommittedInterruptsHeader(value, resumed)).toEqual([]);
  });
});

describe("how an approved call ended", () => {
  test("reads back from what the builder writes", () => {
    for (const ended of APPROVED_CALL_STARTS) {
      expect(approvedCallEndingOf(endedApprovedCallOutput(ended))).toBe(ended);
    }
  });

  test("reads a call stored under other words for the model", () => {
    expect(
      approvedCallEndingOf({
        ended: "not-started",
        error: "Words an earlier release wrote.",
      }),
    ).toBe("not-started");
  });

  test("is no tool's own output", () => {
    for (const output of [
      undefined,
      null,
      "not-started",
      { ended: "not-started" },
      { ended: "finished", error: "Done." },
      { ended: "not-started", error: 1 },
      // A tool's output that happens to share the two keys has more.
      { ended: "not-started", error: "No.", results: [] },
    ]) {
      expect(approvedCallEndingOf(output)).toBeUndefined();
    }
  });
});

test("a turn's level header reads back every level, none when absent, and Ask for one not known", () => {
  for (const level of DESKTOP_RUNNER_APPROVAL_MODES) {
    expect(parseTurnLevelHeader(level)).toBe(level);
  }
  expect(parseTurnLevelHeader(null)).toBeNull();
  expect(parseTurnLevelHeader("")).toBe("ask");
  expect(parseTurnLevelHeader("everything")).toBe("ask");
});
