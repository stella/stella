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
    expect(
      isTranslated(askedToolTitle({ name, input }, en.chat.tool.unknown)),
    ).toBe(true);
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
      expect(
        isTranslated(
          askedToolTitle({ name, input: { later: 1 } }, en.chat.tool.unknown),
        ),
      ).toBe(true);
    }
  });

  test.each([
    ["archive_matter_notes", "Archive matter notes"],
    ["mcp__invalid", "Mcp invalid"],
    ["opaqueID42", "OpaqueID42"],
    ["mcp__calendar__create_event", "Create event (Calendar)"],
    ["mcp____send", "Send"],
    ["mcp__project-files__share__read_only", "Share read only (Project files)"],
  ])("keeps the readable parts of %s", (name, text) => {
    expect(askedToolTitle({ name, input: {} }, en.chat.tool.unknown)).toEqual({
      type: "name",
      text,
    });
  });

  test.each(["mcp____", "mcp__", "___", ""])(
    "uses the translated fallback when %s has no plain name",
    (name) => {
      expect(askedToolTitle({ name, input: {} }, en.chat.tool.unknown)).toEqual(
        {
          type: "tool",
          label: "unknown",
        },
      );
    },
  );

  test("keeps the service beside the translated fallback when the action is missing", () => {
    expect(
      askedToolTitle(
        { name: "mcp__calendar__", input: {} },
        en.chat.tool.unknown,
      ),
    ).toEqual({
      type: "name",
      text: `${en.chat.tool.unknown} (Calendar)`,
    });
  });

  test("keeps the registered desktop title ahead of the connector spelling", () => {
    expect(
      askedToolTitle(
        {
          name: "mcp__stella__copy_documents_to_folder",
          input: {},
        },
        en.chat.tool.unknown,
      ),
    ).toEqual({
      type: "tool",
      label: "copy_documents_to_folder",
    });
  });
});
