import { panic, Result } from "better-result";
import * as v from "valibot";

import type { createMcpClientForConnection } from "@/api/lib/mcp-upstream/connections";

/** The protocol version the older handshake settles on. */
export const OLDER_PROTOCOL_VERSION = "2025-11-25";

export type ConnectorOutboundFetch = NonNullable<
  Parameters<typeof createMcpClientForConnection>[0]["outboundFetch"]
>;
type SafeFetch = ConnectorOutboundFetch["safeOutboundFetchStream"];
export type SafeFetchAnswer = Awaited<ReturnType<SafeFetch>>;
type SafeFetchRequest = Parameters<SafeFetch>[0];

/** A tool the server offers, and what it answers a call with. */
export type ConnectorServerTool = {
  annotations?: { readOnlyHint?: boolean };
  answer: (input: unknown) => unknown;
  inputSchema: Record<string, unknown>;
  name: string;
};

export type ConnectorServerOptions = {
  tools?: readonly ConnectorServerTool[];
  protocol: "older" | "newer";
  sessionId?: string;
  /** The version the server settles on in the older handshake. */
  protocolVersion?: string;
  /** The JSON-RPC method the server answers with a server error. */
  failingMethod?: string;
  /** The session id that server error carries. */
  failingSessionId?: string;
  endSession?: (request: SafeFetchRequest) => Promise<SafeFetchAnswer>;
};

export const connectorAnswer = (
  status: number,
  body = "",
  headers: Record<string, string> = {},
): SafeFetchAnswer =>
  Result.ok({
    body: new Blob([body]).stream(),
    headers: new Headers({ "content-type": "application/json", ...headers }),
    ok: status < 400,
    status,
  });

const requestSchema = v.object({
  id: v.optional(v.union([v.number(), v.string()])),
  method: v.string(),
  params: v.optional(v.unknown()),
});

const callSchema = v.object({
  arguments: v.optional(v.unknown()),
  name: v.string(),
});

const sessionHeader = (sessionId: string | undefined) =>
  sessionId === undefined ? {} : { "mcp-session-id": sessionId };

/** A connector's server behind our outbound fetch: nothing leaves the process. */
export const createConnectorServer = ({
  protocol,
  sessionId,
  protocolVersion = OLDER_PROTOCOL_VERSION,
  failingMethod,
  failingSessionId,
  tools = [],
  endSession = async () => await Promise.resolve(connectorAnswer(200)),
}: ConnectorServerOptions) => {
  const sessionEnds: SafeFetchRequest[] = [];
  const safeOutboundFetchStream: SafeFetch = async (request) => {
    if (request.method === "DELETE") {
      sessionEnds.push(request);
      return await endSession(request);
    }
    if (typeof request.body !== "string") {
      return connectorAnswer(405);
    }
    const message = v.parse(requestSchema, JSON.parse(request.body));
    if (message.method === failingMethod) {
      return connectorAnswer(500, "", sessionHeader(failingSessionId));
    }
    if (message.id === undefined) {
      return connectorAnswer(202);
    }
    const reply = (result: Record<string, unknown>, headers = {}) =>
      connectorAnswer(
        200,
        JSON.stringify({
          id: message.id,
          jsonrpc: "2.0",
          result:
            protocol === "newer"
              ? { resultType: "complete", ...result }
              : result,
        }),
        headers,
      );
    switch (message.method) {
      case "server/discover":
        return protocol === "newer"
          ? reply({
              capabilities: { tools: {} },
              supportedVersions: ["2026-07-28"],
            })
          : connectorAnswer(400);
      case "initialize":
        return reply(
          {
            capabilities: { tools: {} },
            protocolVersion,
            serverInfo: { name: "connector", version: "1" },
          },
          sessionHeader(sessionId),
        );
      case "tools/list":
        return reply({
          cacheScope: "private",
          tools: tools.map(({ annotations, inputSchema, name }) => ({
            ...(annotations === undefined ? {} : { annotations }),
            description: name,
            inputSchema,
            name,
          })),
          ttlMs: 0,
        });
      case "tools/call": {
        const call = v.parse(callSchema, message.params);
        const tool =
          tools.find(({ name }) => name === call.name) ??
          panic(`The connector has no tool ${call.name}`);
        const answer = tool.answer(call.arguments);
        return reply({
          content: [{ text: JSON.stringify(answer), type: "text" }],
        });
      }
      default:
        return panic(`Unexpected MCP request: ${message.method}`);
    }
  };
  const outboundFetch: ConnectorOutboundFetch = {
    safeOutboundFetchStream,
    validateOutboundFetchTarget: async (url) =>
      await Promise.resolve(Result.ok({ addresses: [], url: new URL(url) })),
  };
  return { outboundFetch, sessionEnds };
};
