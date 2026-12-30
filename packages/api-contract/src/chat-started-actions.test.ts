import { describe, expect, test } from "bun:test";

import { endedApprovedCallOutput } from "./chat-approved-call";
import { CHAT_TOOL_DECLINED_ERROR } from "./chat-declined-call";
import { startedActionsText } from "./chat-started-actions";
import { chatToolLabel } from "./chat-tool-activity";

const words = {
  title: ({ name }: { name: string }) => chatToolLabel(name),
  delegated: () => "Delegated",
  list: (names: readonly string[]) => names.join(", "),
  more: ({ action, count }: { action: string; count: number }) =>
    `${action} +${count}`,
  done: ({ done }: { done: string }) => `done: ${done}`,
  unknown: ({ unknown }: { unknown: string }) => `unknown: ${unknown}`,
  mixed: ({ done, unknown }: { done: string; unknown: string }) =>
    `done: ${done}; unknown: ${unknown}`,
};

const call = (name: string, state: string, output?: unknown) => ({
  type: "tool-call",
  name,
  state,
  input: {},
  output,
});
const APPROVED = { approval: { approved: true } };
const FAILED = { error: "The service did not answer" };
const DELETE = "mcp__external__delete_file";

describe("startedActionsText", () => {
  test.each([
    [
      "a service without an action name",
      [call("mcp__calendar__", "complete", {})],
      "done: Calendar",
    ],
    [
      "an action without a service name",
      [call("mcp____send", "complete", {})],
      "done: Send",
    ],
    [
      "a registered desktop tool",
      [call("mcp__stella__copy_documents_to_folder", "complete", {})],
      "done: copy_documents_to_folder",
    ],
    ["nothing", [{ type: "text", content: "" }], null],
    [
      "reads only",
      [
        call("list_templates", "complete", {}),
        call("read_document", "error", FAILED),
      ],
      null,
    ],
    [
      "a question to the person",
      [call("ask-user", "complete", { answer: "Yes" })],
      null,
    ],
    ["a result", [call("web_search", "complete", {})], "done: web_search"],
    [
      "a connector's call",
      [call(DELETE, "complete", {}), { type: "tool-result" }],
      "done: Delete file (External)",
    ],
    [
      "an error",
      [call(DELETE, "error", FAILED)],
      "unknown: Delete file (External)",
    ],
    [
      "a result that says it failed",
      [call("web_search", "complete", { success: false })],
      "unknown: web_search",
    ],
    [
      "no result",
      [{ ...call("web_search", "approval-responded"), ...APPROVED }],
      "unknown: web_search",
    ],
    [
      "a call without its result",
      [call(DELETE, "complete")],
      "unknown: Delete file (External)",
    ],
    [
      "delegated work",
      [call("spawn_subagents", "complete", { results: [] })],
      "unknown: Delegated",
    ],
    [
      "delegated work on the member's computer",
      [
        {
          ...call("harness_native_tool", "complete", { status: "completed" }),
          input: { detail: { kind: "subagent" } },
        },
      ],
      "unknown: Delegated",
    ],
    [
      "a message sent while the turn ran",
      [call("user_message", "complete", {})],
      null,
    ],
    [
      "a turn that ended first",
      [
        call(
          "web_search",
          "error",
          endedApprovedCallOutput("may-have-started"),
        ),
      ],
      "unknown: web_search",
    ],
    [
      "a state this build does not know",
      [call("web_search", "some-later-state")],
      "unknown: web_search",
    ],
    [
      "both, beside a read",
      [
        call("list_templates", "complete", {}),
        call("web_search", "complete", {}),
        call(DELETE, "error", FAILED),
      ],
      "done: web_search; unknown: Delete file (External)",
    ],
    [
      "the same action twice",
      [call("web_search", "complete", {}), call("web_search", "complete", {})],
      "done: web_search",
    ],
    [
      "three actions",
      [
        call("web_search", "complete", {}),
        call("fetch_url", "complete", {}),
        call(DELETE, "complete", {}),
      ],
      "done: web_search, fetch_url, Delete file (External)",
    ],
    [
      "more than three",
      [
        call(DELETE, "complete", {}),
        call("web_search", "complete", {}),
        call("fetch_url", "complete", {}),
        call("delete_document", "complete", {}),
      ],
      "done: Delete file (External) +3",
    ],
  ])("reads %s", (_name, parts, text) => {
    expect(startedActionsText(parts, words)).toBe(text);
  });

  test.each([
    ["awaits an answer", call(DELETE, "approval-requested")],
    ["is still being written", call(DELETE, "input-streaming")],
    [
      "was declined",
      { ...call(DELETE, "error", FAILED), approval: { approved: false } },
    ],
    [
      "was declined, as the wire says it",
      call(DELETE, "error", { error: CHAT_TOOL_DECLINED_ERROR }),
    ],
    [
      "never started",
      call(DELETE, "error", endedApprovedCallOutput("not-started")),
    ],
  ])("leaves out a call that %s", (_name, part) => {
    expect(startedActionsText([part], words)).toBeNull();
  });
});
