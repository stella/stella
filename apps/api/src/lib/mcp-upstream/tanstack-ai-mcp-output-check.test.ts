import type { SpecTypes } from "@modelcontextprotocol/client";
import { toolDefinition } from "@tanstack/ai";
import { createMCPClient } from "@tanstack/ai-mcp";
import type { MCPClient, Transport } from "@tanstack/ai-mcp";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";
import { deferred } from "@stll/test-kit";

import { openConnectorClient } from "@/api/lib/mcp-upstream/connector-client";

const TOOL_NAME = "count_pages";

type ToolResult = Pick<
  SpecTypes["CallToolResult"],
  "isError" | "structuredContent"
>;

type ListingServerOptions = {
  era: "legacy" | "modern";
  /** What the listed tools declare of their answers. */
  outputSchema?: Record<string, unknown>;
  pages: number;
  result: ToolResult;
};

const PAGES_SCHEMA = {
  type: "object",
  properties: { pages: { type: "number" } },
  required: ["pages"],
};

/** Tools with an output schema, the called one on the last page. */
const createListingServer = ({
  era,
  outputSchema = PAGES_SCHEMA,
  pages,
  result,
}: ListingServerOptions) => {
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
                outputSchema,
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
    return async () => await tool.execute?.({}, EXECUTION_CONTEXT);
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
      const client = await openConnectorClient({
        createClient: async (clientOptions) =>
          await createMCPClient({
            ...clientOptions,
            onToolListChanged: () => {
              changeNoticed.resolve(undefined);
            },
            transport: server.transport,
          }),
        endpoint: { fetch, headers: {}, url: "https://service.example/mcp" },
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
        expect(await call()).toBeDefined();
        expect(server.listRequests()).toBe(pages);
        await client.close();
      },
    );

    test.each([
      { answer: "of another shape", outputSchema: PAGES_SCHEMA },
      {
        answer: "that no value can match",
        outputSchema: { type: "object", not: {} },
      },
      {
        answer: "described by a schema that cannot be read",
        outputSchema: { type: "object", $ref: "#/$defs/Missing" },
      },
    ])("takes an answer $answer as it is", async ({ outputSchema }) => {
      for (const era of ["legacy", "modern"] as const) {
        const { call, client } = await connect({
          era,
          outputSchema,
          pages: 1,
          result: WRONG_TYPE,
        });
        expect(JSON.stringify(await call())).toContain(
          path === "a bound definition" ? "counted" : "three",
        );
        await client.close();
      }
    });

    test.each([1, 3])(
      "refuses an answer without structured content, tool on page %d",
      async (pages) => {
        const { call, client } = await connect({
          era: "legacy",
          pages,
          result: {},
        });
        const error = await rejectionOf(call());
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toContain("did not return structured content");
        await client.close();
      },
    );

    test.each(["legacy", "modern"] as const)(
      "passes on that a %s service reports an error",
      async (era) => {
        const { call, client } = await connect({
          era,
          pages: 1,
          result: { isError: true },
        });
        if (path === "a direct call") {
          expect(await call()).toMatchObject({ isError: true });
        } else {
          expect(String(await rejectionOf(call()))).toContain(
            "returned an error: counted",
          );
        }
        await client.close();
      },
    );

    test.each(["legacy", "modern"] as const)(
      `lists a %s server ${path === "a direct call" ? "once more" : "no more"} after its tools changed`,
      async (era) => {
        const { call, changeNoticed, client, server } = await connect({
          era,
          pages: 1,
          result: MATCHING,
        });
        server.reportChangedTools();
        await changeNoticed;
        expect(await call()).toBeDefined();
        expect(await call()).toBeDefined();
        // A direct call asks once for the list it no longer holds.
        expect(server.listRequests()).toBe(path === "a direct call" ? 2 : 1);
        await client.close();
      },
    );
  });
}
