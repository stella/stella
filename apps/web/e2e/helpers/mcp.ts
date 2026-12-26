import type { APIRequestContext } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { observeRead } from "../core/evidence";
import { API_REQUEST_TIMEOUT_MS, E2E_API_ORIGIN } from "./api";

/**
 * MCP calls made by browser specs.
 *
 * A tool that fails still answers with HTTP 200: the failure is in the body,
 * as `isError` or a JSON-RPC `error`. A spec therefore never sees the
 * response. `callMcpTool` returns the result of a call that worked and fails
 * on any other; `refusedMcpTool` is its counterpart for a call that must not
 * work. The `no-raw-e2e-mcp-call` lint rule keeps the endpoint in this module.
 */
const MCP_URL = `${E2E_API_ORIGIN}/mcp`;
const MCP_PROTOCOL_VERSION = "2025-03-26";

const toolAnswerSchema = v.union([
  v.object({ error: v.object({ code: v.number(), message: v.string() }) }),
  v.object({
    result: v.object({
      isError: v.optional(v.boolean(), false),
      content: v.array(v.looseObject({ text: v.optional(v.string()) })),
      structuredContent: v.optional(v.unknown()),
    }),
  }),
]);

type McpToolCall = {
  readonly accessToken: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
};

type McpToolResult = {
  /** The text parts of the answer, joined by line breaks. */
  readonly text: string;
  readonly structuredContent: unknown;
};

type McpOutcome =
  | ({ readonly type: "completed" } & McpToolResult)
  | {
      readonly type: "refused";
      readonly status: number;
      readonly text: string;
    };

const requestTool = async (
  request: APIRequestContext,
  { accessToken, name, args }: McpToolCall,
): Promise<McpOutcome> => {
  const response = await request.post(MCP_URL, {
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${accessToken}`,
      "mcp-method": "tools/call",
      "mcp-name": name,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    },
    data: {
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "tools/call",
      params: { name, arguments: args },
    },
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  const status = response.status();
  if (status !== 200) {
    return { type: "refused", status, text: await response.text() };
  }
  const answer = v.parse(toolAnswerSchema, await response.json());
  if ("error" in answer) {
    return { type: "refused", status, text: answer.error.message };
  }
  const { content, isError, structuredContent } = answer.result;
  const text = content.flatMap((part) => part.text ?? []).join("\n");
  return isError
    ? { type: "refused", status, text }
    : { type: "completed", text, structuredContent };
};

/** Calls a tool that must work and returns what it answered. */
export const callMcpTool = async (
  request: APIRequestContext,
  call: McpToolCall,
): Promise<McpToolResult> => {
  const outcome = await requestTool(request, call);
  return outcome.type === "completed"
    ? { text: outcome.text, structuredContent: outcome.structuredContent }
    : panic(
        `MCP ${call.name} -> ${String(outcome.status)}, refused: ${outcome.text}`,
      );
};

/**
 * `callMcpTool` for a tool that only reads. A journey's evidence counts it as
 * a read of its own, and may send it again.
 */
export const readMcpTool = async (
  request: APIRequestContext,
  call: McpToolCall,
): Promise<McpToolResult> =>
  await observeRead("POST", async () => {
    const answer = await callMcpTool(request, call);
    return {
      response: { ok: () => true, url: () => MCP_URL },
      value: { tool: call.name, ...answer },
    };
  });

/** Calls a tool that must be refused and returns how it was refused. */
export const refusedMcpTool = async (
  request: APIRequestContext,
  call: McpToolCall,
): Promise<{ readonly status: number; readonly text: string }> => {
  const outcome = await requestTool(request, call);
  return outcome.type === "refused"
    ? { status: outcome.status, text: outcome.text }
    : panic(`MCP ${call.name} worked and should have been refused`);
};
