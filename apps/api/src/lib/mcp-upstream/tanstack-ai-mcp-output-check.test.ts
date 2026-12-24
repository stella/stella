import type { SpecTypes } from "@modelcontextprotocol/client";
import { toolDefinition } from "@tanstack/ai";
import { createMCPClient } from "@tanstack/ai-mcp";
import type { MCPClient, Transport } from "@tanstack/ai-mcp";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";
import { deferred } from "@stll/test-kit";

const TOOL_NAME = "count_pages";

type ToolResult = Pick<SpecTypes["CallToolResult"], "structuredContent">;

type ListingServerOptions = {
  era: "legacy" | "modern";
  pages: number;
  result: ToolResult;
};

/** Tools with an output schema, the called one on the last page. */
const createListingServer = ({ era, pages, result }: ListingServerOptions) => {
  const methods: string[] = [];
  const transport: Transport = {
    close: async () => transport.onclose?.(),
    start: async () => undefined,
    send: async (message) => {
      if (!("method" in message) || !("id" in message)) {
        return;
      }
      methods.push(message.method);
      const reply = (body: Record<string, unknown>) => {
        transport.onmessage?.({
          id: message.id,
          jsonrpc: "2.0",
          result: era === "modern" ? { resultType: "complete", ...body } : body,
        });
      };
      const capabilities = { tools: {} };
      switch (message.method) {
        case "server/discover":
          reply({
            capabilities,
            supportedVersions: era === "modern" ? ["2026-07-28"] : [],
          });
          return;
        case "initialize":
          reply({
            capabilities,
            protocolVersion: "2025-11-25",
            serverInfo: { name: "output-check-test", version: "1.0.0" },
          });
          return;
        case "tools/list": {
          const page = Number(message.params?.["cursor"] ?? 0);
          reply({
            ttlMs: 0,
            cacheScope: "private",
            tools: [
              {
                name: page + 1 === pages ? TOOL_NAME : `other_${page}`,
                inputSchema: { properties: {}, type: "object" },
                outputSchema: {
                  type: "object",
                  properties: { pages: { type: "number" } },
                  required: ["pages"],
                },
              },
            ],
            ...(page + 1 < pages ? { nextCursor: String(page + 1) } : {}),
          });
          return;
        }
        case "tools/call":
          reply({ content: [{ text: "counted", type: "text" }], ...result });
          return;
        default:
          throw new TypeError(`Unexpected MCP request: ${message.method}`);
      }
    },
  };
  return {
    listRequests: () =>
      methods.filter((method) => method === "tools/list").length,
    reportChangedTools: () => {
      transport.onmessage?.({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
      });
    },
    transport,
  };
};

const EXECUTION_CONTEXT = { emitCustomEvent: () => undefined };

/** Every way our code calls a connector's tool after listing it. */
const CALL_PATHS = {
  "a discovered tool": async (client: MCPClient) => {
    const tool = (await client.tools()).find(({ name }) => name === TOOL_NAME);
    return async () => await tool?.execute?.({}, EXECUTION_CONTEXT);
  },
  "a bound definition": async (client: MCPClient) => {
    const [tool] = await client.tools([
      toolDefinition({
        description: "Count the pages",
        inputSchema: { properties: {}, type: "object" },
        name: TOOL_NAME,
      }),
    ]);
    return async () => await tool?.execute?.({}, EXECUTION_CONTEXT);
  },
  "a direct call": async (client: MCPClient) => {
    await client.tools();
    return async () => await client.callTool(TOOL_NAME, {});
  },
} as const satisfies Record<
  string,
  (client: MCPClient) => Promise<() => Promise<unknown>>
>;

const MATCHING = { structuredContent: { pages: 3 } };
const WRONG_TYPE = { structuredContent: { pages: "three" } };

for (const [path, list] of Object.entries(CALL_PATHS)) {
  describe(`the output schema through ${path}`, () => {
    const connect = async (options: ListingServerOptions) => {
      const server = createListingServer(options);
      const changeNoticed = deferred<undefined>();
      const client = await createMCPClient({
        onToolListChanged: () => {
          changeNoticed.resolve(undefined);
        },
        transport: server.transport,
      });
      return {
        call: await list(client),
        changeNoticed: changeNoticed.promise,
        client,
        server,
      };
    };

    test.each([
      { era: "legacy", pages: 1 },
      { era: "legacy", pages: 3 },
      { era: "modern", pages: 1 },
      { era: "modern", pages: 3 },
    ] as const)(
      "lists $pages page(s) of a $era server once",
      async ({ era, pages }) => {
        const { call, client, server } = await connect({
          era,
          pages,
          result: MATCHING,
        });
        expect(await call()).toBeDefined();
        expect(server.listRequests()).toBe(pages);
        await client.close();
      },
    );

    const wrongType = {
      result: WRONG_TYPE,
      refusal: "does not match the tool's output schema",
    };
    const missing = {
      result: {},
      refusal: "did not return structured content",
    };
    test.each([
      { pages: 1, ...wrongType },
      { pages: 3, ...wrongType },
      { pages: 1, ...missing },
      { pages: 3, ...missing },
    ])(
      "refuses a result that $refusal, tool on page $pages",
      async ({ pages, refusal, result }) => {
        const { call, client } = await connect({
          era: "legacy",
          pages,
          result,
        });
        const error = await rejectionOf(call());
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toContain(refusal);
        await client.close();
      },
    );

    test("stops checking against a list the server reports as changed", async () => {
      const { call, changeNoticed, client, server } = await connect({
        era: "legacy",
        pages: 1,
        result: WRONG_TYPE,
      });
      server.reportChangedTools();
      await changeNoticed;
      expect(await call()).toBeDefined();
      await client.close();
    });
  });
}
