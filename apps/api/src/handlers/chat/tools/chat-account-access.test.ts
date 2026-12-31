import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { getChatTools } from "@/api/handlers/chat/tools/chat-tools";
import { listStaticMcpToolDefinitions } from "@/api/mcp/static-tool-definitions";
import { chatToolsProps } from "@/api/tests/helpers/chat-tools-props";

const testState = createTestState({ file: import.meta.path, config: env });

const DEMO_EMAIL = "limited@example.test";

const registeredToolNames = (userEmail: string) =>
  Object.entries(getChatTools(chatToolsProps({ userEmail }))).flatMap(
    ([name, tool]) => (tool === undefined ? [] : [name]),
  );

const standardWriteToolNames = new Set(
  listStaticMcpToolDefinitions().flatMap((definition) =>
    definition.access === "write" && definition.accountAccess === "standard"
      ? [definition.name]
      : [],
  ),
);

describe("chat account access", () => {
  // Hand-written chat tools share names with MCP definitions; each must honour
  // the declared account access, not only its own registration gate.
  test("the demo account is offered no tool its MCP definition declares standard", () => {
    testState.setConfig("DEMO_ACCOUNT_EMAIL", DEMO_EMAIL);

    const demo = registeredToolNames(DEMO_EMAIL);
    expect(demo.filter((name) => standardWriteToolNames.has(name))).toEqual([]);
    expect(demo).toContain("list_templates");
    expect(registeredToolNames("member@example.test")).toContain(
      "fill_template",
    );
  });
});
