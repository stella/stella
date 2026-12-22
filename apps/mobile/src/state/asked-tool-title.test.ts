import { describe, expect, test } from "bun:test";

import { CHAT_LOCAL_RUN_TOOL_NAMES } from "@stll/api-contract/chat-local-run-tool";
import type { HarnessChatToolName } from "@stll/api-contract/chat-tool-activity";

import en from "@/i18n/langs/en.json";
import { askedToolTitle } from "@/state/asked-tool-title";

/** Whether the phone has a text of its own for `title`. */
const isTranslated = (title: ReturnType<typeof askedToolTitle>): boolean => {
  switch (title.type) {
    case "tool":
      return title.label in en.chat.tool;
    case "step":
      return title.kind in en.chat.localRun.title;
    case "name":
      return false;
    default:
      title satisfies never;
      return false;
  }
};

describe("what an approval calls its tool", () => {
  test.each([
    [CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution, { command: "ls" }],
    [
      CHAT_LOCAL_RUN_TOOL_NAMES.fileChange,
      { changes: [{ path: "a.md", kind: "update" }] },
    ],
    [
      CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool,
      { tool: "Read", detail: { kind: "read", path: "a.md" } },
    ],
    [CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool, { tool: "SomeLaterTool" }],
  ])("is a text of the phone's language for %s", (name, input) => {
    expect(isTranslated(askedToolTitle({ name, input }))).toBe(true);
  });

  test("is one for every step a coding agent takes, whatever it was given", () => {
    const names = {
      command_execution: true,
      file_change: true,
      harness_native_tool: true,
      harness_unsupported_item: true,
      harness_web_search: true,
      local_browser: true,
      request_permissions: true,
      request_user_input: true,
    } as const satisfies Record<HarnessChatToolName, true>;
    for (const name of Object.keys(names)) {
      expect(isTranslated(askedToolTitle({ name, input: { later: 1 } }))).toBe(
        true,
      );
    }
  });

  test("is a connected tool's own name", () => {
    expect(askedToolTitle({ name: "mcp__files__change", input: {} }).type).toBe(
      "name",
    );
  });
});
