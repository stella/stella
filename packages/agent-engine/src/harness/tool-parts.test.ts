import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { BUILT_IN_CHAT_TOOL_POLICY_KINDS } from "@stll/api-contract/chat-tool-policy";
import { MCP_CHAT_TOOL_POLICY_KINDS } from "@stll/api-contract/mcp-chat-tool-policy";
import { STELLA_MCP_TOOL_NAMES } from "@stll/api-contract/mcp-tool-names";
import { assertProperty } from "@stll/property-testing";

import { harnessToolCall, mergeToolCall } from "./acp/tool-calls";
import { toolCallForUse } from "./claude-code/items";
import { toolCallForItem } from "./codex/items";
import {
  directOnlyServerName,
  HARNESS_TOOL_NAMES,
  LOCAL_BROWSER_MCP_SERVER_NAME,
  mcpToolCall,
  mcpToolCallName,
  nativeToolCall,
  shownToolInput,
  shownToolResult,
  stepOfSubagent,
  unsupportedItem,
} from "./tool-parts";

const STELLA = "stella";

const isChatTool = (name: string) =>
  Object.hasOwn(BUILT_IN_CHAT_TOOL_POLICY_KINDS, name);

describe("MCP tool call names", () => {
  test("a stella tool never takes the name of a different chat tool", () => {
    for (const tool of STELLA_MCP_TOOL_NAMES) {
      const name = mcpToolCallName({
        server: STELLA,
        tool,
        stellaServer: STELLA,
      });
      if (name === tool && isChatTool(name)) {
        expect(Object.hasOwn(MCP_CHAT_TOOL_POLICY_KINDS, name)).toBe(true);
      }
      expect([tool, `mcp__${STELLA}__${tool}`]).toContain(name);
    }
  });

  test("every chat-projected stella tool keeps its chat name", () => {
    const projected = Object.keys(MCP_CHAT_TOOL_POLICY_KINDS);
    // Reads as well as writes: the memory chips read this one by its name.
    expect(projected).toContain("search_memory");
    for (const tool of projected) {
      expect(
        mcpToolCallName({ server: STELLA, tool, stellaServer: STELLA }),
      ).toBe(tool);
    }
  });

  test("a registry name that is a hand-written chat tool keeps its server prefix", () => {
    // The fixture must reach the collision: a registry tool whose name is a
    // different chat tool.
    expect(STELLA_MCP_TOOL_NAMES).toContain("read_document");
    expect(isChatTool("read_document")).toBe(true);
    expect(Object.hasOwn(MCP_CHAT_TOOL_POLICY_KINDS, "read_document")).toBe(
      false,
    );
    expect(
      mcpToolCallName({
        server: STELLA,
        tool: "read_document",
        stellaServer: STELLA,
      }),
    ).toBe("mcp__stella__read_document");
  });

  test("a registry read with no chat tool of its name is named by the registry", () => {
    expect(isChatTool("search_case_law")).toBe(false);
    expect(
      mcpToolCallName({
        server: STELLA,
        tool: "search_case_law",
        stellaServer: STELLA,
      }),
    ).toBe("search_case_law");
  });

  test("connector tools and tools outside the registry keep the MCP form", () => {
    expect(
      mcpToolCallName({
        server: "docs",
        tool: "search_case_law",
        stellaServer: STELLA,
      }),
    ).toBe("mcp__docs__search_case_law");
    expect(
      mcpToolCallName({
        server: STELLA,
        tool: "skill_lease_review",
        stellaServer: STELLA,
      }),
    ).toBe("mcp__stella__skill_lease_review");
    // The binding's server name decides, not the literal "stella".
    expect(
      mcpToolCallName({
        server: STELLA,
        tool: "search_case_law",
        stellaServer: "stella_run",
      }),
    ).toBe("mcp__stella__search_case_law");
  });
});

describe("browser steps", () => {
  test("a step reads alike from either registration of the browser tools", () => {
    for (const server of [
      LOCAL_BROWSER_MCP_SERVER_NAME,
      directOnlyServerName(LOCAL_BROWSER_MCP_SERVER_NAME),
    ]) {
      expect(
        mcpToolCall({
          id: "call-1",
          input: { url: "https://fixture-library.test/", ref: "E1" },
          server,
          stellaServer: STELLA,
          tool: "open",
        }),
      ).toEqual(
        nativeToolCall("call-1", {
          name: HARNESS_TOOL_NAMES.browser,
          input: { action: "open", url: "https://fixture-library.test/" },
        }),
      );
    }
  });
});

describe("harness activity names", () => {
  test("no harness-native name is a chat tool or a stella tool", () => {
    const registry = new Set<string>(STELLA_MCP_TOOL_NAMES);
    for (const name of Object.values(HARNESS_TOOL_NAMES)) {
      expect(isChatTool(name)).toBe(false);
      expect(registry.has(name)).toBe(false);
    }
  });

  test("an unsupported item carries only its kind, bounded", () => {
    const { toolCall, result } = unsupportedItem("item-1", "x".repeat(500));
    expect(toolCall.name).toBe(HARNESS_TOOL_NAMES.unsupportedItem);
    expect(toolCall.input).toEqual({ itemType: "x".repeat(128) });
    expect(result.status).toBe("failed");
    expect(JSON.parse(result.content)).toEqual({ status: "failed" });
  });
});

describe("a moved file", () => {
  test("names both paths relative to the run's folder, and one outside it whole", () => {
    const changes = [
      { path: "/run/a.md", kind: "move" as const, movedTo: "/run/b/a.md" },
      { path: "/run/c.md", kind: "move" as const, movedTo: "/elsewhere/c.md" },
    ];
    const shown = [
      { path: "a.md", kind: "move", movedTo: "b/a.md" },
      { path: "c.md", kind: "move", movedTo: "/elsewhere/c.md" },
    ];
    const call = nativeToolCall("call-move", {
      name: HARNESS_TOOL_NAMES.fileChange,
      input: { changes },
    });
    expect(shownToolInput(call, "/run")).toEqual({ changes: shown });
    expect(
      JSON.parse(
        shownToolResult(
          call,
          JSON.stringify({ changes, status: "completed" }),
          false,
          "/run",
        ),
      ),
    ).toEqual({ changes: shown, status: "completed" });
  });
});

describe("a step a subagent took", () => {
  const text = fc.string({ unit: "binary", maxLength: 1500 });
  const steps = fc.oneof(
    fc.record({
      name: fc.constant(HARNESS_TOOL_NAMES.commandExecution),
      input: fc.record({ command: text }),
    }),
    fc.record({
      name: fc.constant(HARNESS_TOOL_NAMES.fileChange),
      input: fc.record({
        changes: fc.array(
          fc.oneof(
            fc.record({
              path: text,
              kind: fc.constantFrom("add" as const, "update" as const),
            }),
            fc.record({
              path: text,
              kind: fc.constant("move" as const),
              movedTo: text,
            }),
          ),
          { maxLength: 60 },
        ),
      }),
    }),
    fc.record({
      name: fc.constant(HARNESS_TOOL_NAMES.webSearch),
      input: fc.record({ query: text }),
    }),
    fc.record({
      name: fc.constant(HARNESS_TOOL_NAMES.nativeTool),
      input: fc.record({
        tool: text,
        detail: fc.oneof(
          fc.record({ kind: fc.constant("read"), path: text }),
          fc.record({ kind: fc.constant("image"), path: text }),
          fc.record({ kind: fc.constant("subagent"), description: text }),
        ),
      }),
    }),
    fc.record({
      name: fc.constant(HARNESS_TOOL_NAMES.unsupportedItem),
      input: fc.record({ itemType: text }),
    }),
  );

  test("a step a subagent took shows what the same step shows on the main thread, and names the subagent beside it", async () => {
    await assertProperty(
      "a step a subagent took shows what the same step shows on the main thread, and names the subagent beside it",
      fc.property(
        steps,
        fc.string({ minLength: 1, maxLength: 64 }),
        (step, parentCallId) => {
          const call = nativeToolCall("step-1", step);
          const inSubagent = stepOfSubagent(call, parentCallId);
          expect(stepOfSubagent(call, null)).toBe(call);
          expect(inSubagent.parentCallId).toBe(parentCallId);
          // The same bounded fields: naming a subagent neither adds to a
          // step's input nor cuts it differently.
          expect(shownToolInput(inSubagent, "/workspace")).toEqual(
            shownToolInput(call, "/workspace"),
          );
        },
      ),
    );
  });

  test("a call that is not a native step names its subagent too, its input untouched", () => {
    const call = {
      id: "call-1",
      name: "mcp__docs__search",
      input: { query: "lease" },
    };
    expect(stepOfSubagent(call, "call-agent")).toEqual({
      ...call,
      parentCallId: "call-agent",
    });
    expect(
      shownToolInput(stepOfSubagent(call, "call-agent"), "/workspace"),
    ).toEqual(call.input);
  });

  test("an argument that is a path in the run's folder is told relative to it, at any depth", () => {
    expect(
      shownToolInput(
        {
          id: "call-1",
          name: "mcp__docs__compare",
          input: {
            base: "/workspace/a.md",
            others: [{ file: "/workspace/docs/b.md" }, "/elsewhere/c.md"],
            note: "reads /workspace/a.md",
            limit: 2,
          },
        },
        "/workspace",
      ),
    ).toEqual({
      base: "a.md",
      others: [{ file: "docs/b.md" }, "/elsewhere/c.md"],
      note: "reads /workspace/a.md",
      limit: 2,
    });
  });

  const CONNECTORS = ["docs", "stella_docs", "mystella"];

  /** The call each adapter reports for `tool` of `server`. */
  const reportedCalls = (
    server: string,
    tool: string,
    input: Record<string, unknown>,
  ) => {
    const spelled = `mcp__${server}__${tool}`;
    return [
      toolCallForItem(
        {
          type: "mcpToolCall",
          id: "call-1",
          server,
          tool,
          status: "inProgress",
          arguments: input,
        },
        STELLA,
      ),
      toolCallForUse({ id: "call-1", name: spelled, input }, STELLA, null),
      toolCallForUse({ id: "call-1", name: spelled, input }, STELLA, "agent"),
      ...[
        spelled,
        `Running ${spelled}?`,
        `mcp_${server}_${tool}`,
        `${server}__${tool}`,
        `${server}/${tool}`,
        `${tool} (${server} MCP Server)`,
      ].map((title) =>
        harnessToolCall(
          mergeToolCall(null, {
            toolCallId: "call-1",
            title,
            rawInput: { ...input },
          }),
          { stella: STELLA, others: CONNECTORS },
        ),
      ),
    ];
  };

  const isChatNamed = (tool: string) =>
    mcpToolCallName({ server: STELLA, tool, stellaServer: STELLA }) === tool;
  const chatNamed = STELLA_MCP_TOOL_NAMES.filter(isChatNamed);
  const colliding = STELLA_MCP_TOOL_NAMES.filter((tool) => !isChatNamed(tool));
  const registered = new Set<string>(STELLA_MCP_TOOL_NAMES);
  const unknown = fc
    .stringMatching(/^[a-z]{1,12}$/u)
    .map((word) => `later_${word}`)
    .filter((tool) => !registered.has(tool));

  test("a stella tool's input is told as the server receives it, a connector's with its paths in the run's folder relative", async () => {
    expect(chatNamed).toContain("save_task");
    expect(colliding).toContain("read_document");
    await assertProperty(
      "a stella tool's input is told as the server receives it, a connector's with its paths in the run's folder relative",
      fc.property(
        fc.oneof(
          fc.constantFrom(...chatNamed),
          fc.constantFrom(...colliding),
          unknown,
        ),
        fc.constantFrom(...CONNECTORS),
        fc.array(fc.stringMatching(/^[a-z]{1,8}$/u), {
          minLength: 1,
          maxLength: 3,
        }),
        fc.string({ maxLength: 8 }),
        (tool, connector, parts, note) => {
          const relative = parts.join("/");
          const file = `/workspace/${relative}`;
          const input = { file, others: [{ file }, note], note };
          for (const call of reportedCalls(STELLA, tool, input)) {
            expect(shownToolInput(call, "/workspace")).toEqual(input);
          }
          for (const call of reportedCalls(connector, tool, input)) {
            expect(call.name).toBe(`mcp__${connector}__${tool}`);
            expect(shownToolInput(call, "/workspace")).toEqual({
              file: relative,
              others: [{ file: relative }, note],
              note,
            });
          }
        },
      ),
    );
  });
});
