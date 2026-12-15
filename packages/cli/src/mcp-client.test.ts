import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/client";
import { Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import { respondToMcpLifecycle } from "../tests/mcp-test-lifecycle.js";
import { CLI_VERSION } from "./generated/cli-version.js";
import {
  callTool,
  fetchToolsListRaw,
  listResources,
  listTools,
  readResource,
} from "./mcp-client.js";

const toolsListBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: { tools: [] },
});

describe("fetchToolsListRaw authenticated omission evidence", () => {
  test("returns effective scopes and the exact omitted tools attested per reason", async () => {
    const replayHeaders: (string | null)[] = [];
    const authorizationHeaders: (string | null)[] = [];
    let initializeVersion: string | undefined;
    const methods: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        replayHeaders.push(request.headers.get("Idempotency-Key"));
        if (request.method === "GET") {
          return new Response(null, { status: 405 });
        }
        authorizationHeaders.push(request.headers.get("authorization"));
        const body: {
          method?: string;
          params?: { clientInfo?: { version?: string } };
        } = JSON.parse(await request.text());
        if (body.method !== undefined) {
          methods.push(body.method);
        }
        if (body.method === "initialize") {
          initializeVersion = body.params?.clientInfo?.version;
        }
        const lifecycle = respondToMcpLifecycle(body);
        return (
          lifecycle ??
          new Response(toolsListBody, {
            headers: {
              "Content-Type": "application/json",
              "x-stella-api-contract-version": "3",
              "x-stella-scopes": "stella:read stella:search",
              "x-stella-scope-omitted-tools": "save_filled_template",
              "x-stella-feature-omitted-tools":
                "list_time_entries search_case_law",
              "x-stella-feature-omitted-capabilities":
                "time-entries.csv.export usage.entitlement.get",
            },
          })
        );
      },
    });

    try {
      const result = await fetchToolsListRaw({
        serverUrl: server.url.origin,
        token: "test-token",
      });

      expect(Result.isOk(result)).toBe(true);
      if (Result.isOk(result)) {
        expect(result.value.apiProtocol).toBe("3");
        expect(result.value.grantedScopes).toEqual([
          "stella:read",
          "stella:search",
        ]);
        expect(result.value.scopeOmittedTools).toEqual([
          "save_filled_template",
        ]);
        expect(result.value.featureOmittedTools).toEqual([
          "list_time_entries",
          "search_case_law",
        ]);
        expect(result.value.featureOmittedCapabilities).toEqual([
          "time-entries.csv.export",
          "usage.entitlement.get",
        ]);
        expect(methods).toEqual([
          "initialize",
          "notifications/initialized",
          "tools/list",
        ]);
        expect(authorizationHeaders).toEqual(
          methods.map(() => "Bearer test-token"),
        );
        expect(initializeVersion).toBe(CLI_VERSION);
      }
      expect(replayHeaders.length).toBeGreaterThan(0);
      expect(replayHeaders.every((header) => header === null)).toBe(true);
    } finally {
      void server.stop(true);
    }
  });

  test("leaves scope evidence absent for an older unattested server", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        if (request.method === "GET") {
          return new Response(null, { status: 405 });
        }
        const body: { method?: string } = JSON.parse(await request.text());
        const lifecycle = respondToMcpLifecycle(body);
        return (
          lifecycle ??
          new Response(toolsListBody, {
            headers: { "Content-Type": "application/json" },
          })
        );
      },
    });

    try {
      const result = await fetchToolsListRaw({
        serverUrl: server.url.origin,
        token: "test-token",
      });

      expect(Result.isOk(result)).toBe(true);
      if (Result.isOk(result)) {
        expect(result.value.grantedScopes).toBeUndefined();
        expect(result.value.scopeOmittedTools).toBeUndefined();
        expect(result.value.featureOmittedTools).toBeUndefined();
        expect(result.value.featureOmittedCapabilities).toBeUndefined();
      }
    } finally {
      void server.stop(true);
    }
  });

  test("does not buffer a persistent SSE tools/list response for evidence", async () => {
    const encoder = new TextEncoder();
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        if (request.method === "GET") {
          return new Response(null, { status: 405 });
        }
        const body: { id?: string | number; method?: string } = JSON.parse(
          await request.text(),
        );
        const lifecycle = respondToMcpLifecycle(body);
        if (lifecycle !== null) {
          return lifecycle;
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: message\ndata: ${JSON.stringify({
                    jsonrpc: "2.0",
                    id: body.id,
                    result: { tools: [] },
                  })}\n\n`,
                ),
              );
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });

    try {
      const result = await fetchToolsListRaw({
        serverUrl: server.url.origin,
        token: "test-token",
        timeoutMs: 100,
      });

      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.message).toContain(
          "did not expose tools/list evidence",
        );
      }
    } finally {
      void server.stop(true);
    }
  });
});

describe("resources/read content policy", () => {
  test("rejects binary resources instead of returning a payload-less entry", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        if (request.method === "GET") {
          return new Response(null, { status: 405 });
        }
        const body: { id?: string | number; method?: string } = JSON.parse(
          await request.text(),
        );
        const lifecycle = respondToMcpLifecycle(body);
        if (lifecycle !== null) {
          return lifecycle;
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            contents: [
              {
                blob: "AA==",
                mimeType: "application/octet-stream",
                uri: "stella://binary",
              },
            ],
          },
        });
      },
    });

    try {
      const result = await readResource({
        serverUrl: server.url.origin,
        token: "test-token",
        uri: "stella://binary",
      });

      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.message).toContain(
          "Binary MCP resource stella://binary is not supported",
        );
      }
    } finally {
      void server.stop(true);
    }
  });
});

describe("tools/call timeout policy", () => {
  test("a tool-specific finite deadline can exceed the generic deadline", async () => {
    const replayHeaders: (string | null)[] = [];
    let holdResponses = true;
    const held: (() => void)[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        replayHeaders.push(request.headers.get("Idempotency-Key"));
        if (request.method === "GET") {
          return new Response(null, { status: 405 });
        }
        const body: { method?: string } = JSON.parse(await request.text());
        const lifecycle = respondToMcpLifecycle(body);
        if (lifecycle !== null) {
          return lifecycle;
        }
        if (holdResponses) {
          await new Promise<void>((resolve) => {
            held.push(resolve);
            request.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "ok" }] },
        });
      },
    });
    const input = {
      serverUrl: server.url.origin,
      token: "test-token",
      name: "save_filled_template",
      args: {},
    };

    try {
      expect(Result.isError(await callTool({ ...input, timeoutMs: 1 }))).toBe(
        true,
      );
      holdResponses = false;
      expect(Result.isOk(await callTool({ ...input, timeoutMs: 100 }))).toBe(
        true,
      );
      expect(replayHeaders.length).toBeGreaterThan(0);
      expect(replayHeaders.every((header) => header === null)).toBe(true);
    } finally {
      for (const release of held) {
        release();
      }
      void server.stop(true);
    }
  });
});

describe("metadata operation timeout policy", () => {
  test("forwards a caller deadline to tool and resource SDK operations", async () => {
    const replayHeaders: (string | null)[] = [];
    const shortTimeoutMs = 50;
    const longTimeoutMs = 500;
    let holdResponses = true;
    const held: (() => void)[] = [];
    const targetMethods: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        replayHeaders.push(request.headers.get("Idempotency-Key"));
        if (request.method === "GET") {
          return new Response(null, { status: 405 });
        }
        const body: { id?: string | number; method?: string } = JSON.parse(
          await request.text(),
        );
        const lifecycle = respondToMcpLifecycle(body);
        if (lifecycle !== null) {
          return lifecycle;
        }
        if (body.method !== undefined) {
          targetMethods.push(body.method);
        }
        if (holdResponses) {
          await new Promise<void>((resolve) => {
            held.push(resolve);
            request.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        }
        let result: Record<string, unknown>;
        if (body.method === "tools/list") {
          result = { tools: [] };
        } else if (body.method === "resources/list") {
          result = { resources: [] };
        } else {
          result = {
            contents: [{ uri: "stella://about", text: "about stella" }],
          };
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result });
      },
    });
    const connection = {
      serverUrl: server.url.origin,
      token: "test-token",
    };
    try {
      let methodCount = targetMethods.length;
      holdResponses = true;
      expect(
        Result.isError(
          await listTools({ ...connection, timeoutMs: shortTimeoutMs }),
        ),
      ).toBe(true);
      expect(targetMethods.slice(methodCount)).toContain("tools/list");
      methodCount = targetMethods.length;
      holdResponses = false;
      expect(
        Result.isOk(
          await listTools({ ...connection, timeoutMs: longTimeoutMs }),
        ),
      ).toBe(true);
      expect(targetMethods.slice(methodCount)).toContain("tools/list");
      methodCount = targetMethods.length;
      holdResponses = true;
      expect(
        Result.isError(
          await listResources({ ...connection, timeoutMs: shortTimeoutMs }),
        ),
      ).toBe(true);
      expect(targetMethods.slice(methodCount)).toContain("resources/list");
      methodCount = targetMethods.length;
      holdResponses = false;
      expect(
        Result.isOk(
          await listResources({ ...connection, timeoutMs: longTimeoutMs }),
        ),
      ).toBe(true);
      expect(targetMethods.slice(methodCount)).toContain("resources/list");
      methodCount = targetMethods.length;
      holdResponses = true;
      expect(
        Result.isError(
          await readResource({
            ...connection,
            timeoutMs: shortTimeoutMs,
            uri: "stella://about",
          }),
        ),
      ).toBe(true);
      expect(targetMethods.slice(methodCount)).toContain("resources/read");
      methodCount = targetMethods.length;
      holdResponses = false;
      expect(
        Result.isOk(
          await readResource({
            ...connection,
            timeoutMs: longTimeoutMs,
            uri: "stella://about",
          }),
        ),
      ).toBe(true);
      expect(targetMethods.slice(methodCount)).toContain("resources/read");
      expect(replayHeaders.length).toBeGreaterThan(0);
      expect(replayHeaders.every((header) => header === null)).toBe(true);
    } finally {
      for (const release of held) {
        release();
      }
      void server.stop(true);
    }
  });
});

describe("MCP SDK diagnostics", () => {
  const serveTools = ({
    advertiseTools,
    tools,
  }: {
    advertiseTools: boolean;
    tools: readonly Record<string, unknown>[];
  }) =>
    Bun.serve({
      port: 0,
      fetch: async (request) => {
        if (request.method === "GET") {
          return new Response(null, { status: 405 });
        }
        const body: { id?: number | string; method?: string } = JSON.parse(
          await request.text(),
        );
        if (body.method === "initialize" && !advertiseTools) {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              capabilities: { resources: {} },
              serverInfo: { name: "stella-cli-test", version: "1.0.0" },
            },
          });
        }
        return (
          respondToMcpLifecycle(body) ??
          Response.json({ jsonrpc: "2.0", id: body.id, result: { tools } })
        );
      },
    });

  const captureOutput = () => {
    const stderr: string[] = [];
    const stdout: string[] = [];
    const capture =
      (into: string[]) =>
      (chunk: string | Uint8Array): boolean => {
        into.push(
          typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
        );
        return true;
      };
    const spies = [
      spyOn(process.stderr, "write").mockImplementation(capture(stderr)),
      spyOn(process.stdout, "write").mockImplementation(capture(stdout)),
      spyOn(console, "debug").mockImplementation((...args: unknown[]) => {
        stdout.push(args.join(" "));
      }),
      spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
        stderr.push(`console.warn ${args.join(" ")}`);
      }),
    ];
    return {
      restore: () => {
        for (const spy of spies) {
          spy.mockRestore();
        }
      },
      stderr,
      stdout,
    };
  };

  test("an SDK debug note never reaches stdout", async () => {
    const server = serveTools({ advertiseTools: false, tools: [] });
    const output = captureOutput();
    try {
      const result = await listTools({
        serverUrl: server.url.origin,
        token: "test-token",
      });
      output.restore();

      expect(Result.isOk(result)).toBe(true);
      expect(output.stdout).toEqual([]);
      expect(output.stderr).toEqual([]);
    } finally {
      output.restore();
      void server.stop(true);
    }
  });
});
