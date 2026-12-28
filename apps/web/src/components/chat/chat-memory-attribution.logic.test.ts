import { describe, expect, test } from "bun:test";

import { extractMessageMemoryReferences } from "@/components/chat/chat-memory-attribution.logic";

describe("extractMessageMemoryReferences", () => {
  // Stored chats keep the tool's earlier name.
  test.each(["search_memory", "search-memory"])(
    "extracts unique referenced and saved memory IDs from completed tool calls (%s)",
    (searchTool) => {
      const parts = [
        {
          type: "tool-call",
          id: "call_1",
          name: searchTool,
          arguments: '{"query":"OSCOLA"}',
          state: "complete",
          output: {
            query: "OSCOLA",
            results: [
              { memoryId: "mem_1", content: "Use OSCOLA" },
              { memoryId: "mem_2", content: "Use numbered headings" },
              { memoryId: "mem_1", content: "Duplicate" },
            ],
          },
        },
        {
          type: "tool-call",
          id: "call_2",
          name: "remember",
          arguments: '{"content":"Use OSCOLA"}',
          state: "complete",
          output: {
            status: "saved",
            memoryId: "mem_2",
          },
        },
        {
          type: "tool-call",
          id: "call_3",
          name: searchTool,
          arguments: '{"query":"pending"}',
          state: "input-streaming",
        },
      ];

      expect(extractMessageMemoryReferences(parts)).toEqual([
        { memoryId: "mem_1", role: "referenced" },
        { memoryId: "mem_2", role: "saved" },
      ]);
    },
  );

  test("returns empty array when no memory tool calls completed", () => {
    const parts = [{ type: "text", content: "Hello world" }];
    expect(extractMessageMemoryReferences(parts)).toEqual([]);
  });
});
