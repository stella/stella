import { describe, expect, test } from "bun:test";

import {
  CHAT_TOOL_EXECUTOR,
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
} from "@stll/api-contract/chat";

import { storedWebSearches } from "@/api/handlers/chat/tools/stored-web-searches";
import type { ChatPart } from "@/api/handlers/chat/types";
import type { WebSearchOutput } from "@/api/lib/web-search/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const OUTPUT: WebSearchOutput = {
  query: "deadlines",
  jurisdiction: "global",
  provider: "tavily",
  results: [
    {
      id: "call-0",
      url: "https://searched.invalid/page",
      title: "A page",
      snippet: "See also https://linked.invalid/page",
      source: "searched.invalid",
    },
  ],
};

const storedCall = (overrides: object) =>
  asTestRaw<ChatPart>({
    type: "tool-call",
    id: "call",
    name: "web_search",
    arguments: "{}",
    input: { query: "deadlines" },
    state: "complete",
    output: OUTPUT,
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.server },
    ...overrides,
  });

describe("the searches of a stored answer", () => {
  test("are the ones this server ran", () => {
    expect(storedWebSearches([storedCall({})])).toEqual([OUTPUT]);
  });

  test.each([
    {
      from: "the member's computer",
      call: {
        metadata: {
          [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.harness,
        },
      },
    },
    {
      from: "the browser",
      call: {
        metadata: {
          [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.client,
        },
      },
    },
    { from: "nobody on record", call: { metadata: undefined } },
    { from: "another tool", call: { name: "mcp__search__web_search" } },
  ])("leave out a result from $from", ({ call }) => {
    expect(storedWebSearches([storedCall(call)])).toEqual([]);
  });

  test.each([
    { state: "is missing", output: undefined },
    { state: "failed", output: { error: "Web search failed" } },
    { state: "has another shape", output: { ...OUTPUT, extra: true } },
  ])("leave out a result that $state", ({ output }) => {
    expect(storedWebSearches([storedCall({ output })])).toEqual([]);
  });
});
