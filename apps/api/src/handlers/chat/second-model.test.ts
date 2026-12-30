import { describe, expect, test } from "bun:test";

import {
  BUILT_IN_CHAT_TOOL_POLICY_KINDS,
  CHAT_TOOL_POLICY_KIND,
} from "@stll/api-contract/chat-tool-policy";

import { isUnaskedReadTool } from "@/api/handlers/chat/second-model";

describe("isUnaskedReadTool", () => {
  test.each(["list_templates", "read_document", "search_library"])(
    "%s reads unasked",
    (name) => {
      expect(isUnaskedReadTool(name)).toBe(true);
    },
  );

  test.each([
    // Reads that ask first.
    "web_search",
    "fetch_url",
    "search-all-past-chats",
    // Unasked, and more than a read.
    "create-document",
    "save_site_notes",
    "skill_build",
    "spawn_subagents",
    // Names the registry does not hold.
    "mcp__external__read",
    "get_everything",
    "toString",
    "",
  ])("%p does not", (name) => {
    expect(isUnaskedReadTool(name)).toBe(false);
  });

  test("a tool that needs approval never does", () => {
    const unasked = Object.entries(BUILT_IN_CHAT_TOOL_POLICY_KINDS)
      .filter(([name]) => isUnaskedReadTool(name))
      .map(([, kind]) => kind);
    expect(new Set(unasked)).toEqual(new Set([CHAT_TOOL_POLICY_KIND.internal]));
  });
});
