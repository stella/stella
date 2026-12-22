import { EventType } from "@tanstack/ai";
import type { ChatMiddleware } from "@tanstack/ai";
import { Result } from "better-result";

import { SANDBOX_NO_MCP, type SandboxMcp } from "@stll/agent-engine";
import { readChatStepLedger } from "@stll/api-contract/chat-step-ledger";
import { isKnownChatToolName } from "@stll/api-contract/chat-tool-activity";

import { getServerAnalytics } from "@/api/lib/analytics/client";
import {
  type ChatToolCalledProperties,
  SERVER_ANALYTICS_EVENTS,
} from "@/api/lib/analytics/server-analytics";
import { productUsagePrincipal } from "@/api/lib/auth/principal-audience";
import { getReviewAccountConfig } from "@/api/lib/auth/review-account";
import {
  dynamicToolNamespaceOf,
  toolNameOnMcpServer,
} from "@/api/lib/mcp-upstream/namespace";
import { reportEmitFailure } from "@/api/lib/observability/failure-shadow";
import { getChatRegistryToolDefinition } from "@/api/mcp/static-tool-definitions";

/** Keeps tenant-defined and model-invented names out of telemetry. */
const classifyChatMetricToolName = (toolName: string): string =>
  isKnownChatToolName(toolName) ||
  getChatRegistryToolDefinition(toolName) !== undefined
    ? toolName
    : (dynamicToolNamespaceOf(toolName) ?? "unknown");

type ChatToolCallMetricsOptions = {
  organizationId: string;
  userId: string;
  /** The run's sandbox, which reaches stella's own tools over MCP. */
  sandboxRun?: { mcp: SandboxMcp } | undefined;
};

/**
 * Counts each tool a turn calls, by name alone. A call counts when the model
 * makes it, so one that a page runs or a person declines counts too. A script's
 * reads count from its step ledger, which names the first
 * `CHAT_STEP_LEDGER_LIMITS.calls` of them.
 */
export const createChatToolCallMetrics = ({
  organizationId,
  userId,
  sandboxRun,
}: ChatToolCallMetricsOptions): ChatMiddleware => {
  const seenCallIds = new Set<string>();
  const stellaMcp = sandboxRun?.mcp;
  const calledToolName = (toolName: string): string =>
    stellaMcp === undefined || stellaMcp === SANDBOX_NO_MCP
      ? toolName
      : toolNameOnMcpServer(toolName, stellaMcp);

  const record = (
    toolName: string,
    caller: ChatToolCalledProperties["caller"],
  ): void => {
    // Telemetry only: a broken client cannot end the turn.
    const sent = Result.try({
      try: () => {
        const customer = productUsagePrincipal(
          { organizationId, userId },
          getReviewAccountConfig(),
        );
        if (customer === null) {
          return;
        }
        getServerAnalytics().capture({
          distinctId: customer.distinctId,
          event: SERVER_ANALYTICS_EVENTS.chatToolCalled,
          groups: { organization: customer.organizationId },
          properties: { tool: classifyChatMetricToolName(toolName), caller },
        });
      },
      catch: (cause) => cause,
    });
    if (sent.isErr()) {
      reportEmitFailure("capture", sent.error);
    }
  };

  return {
    name: "stella-chat-tool-call-metrics",
    onStart: (ctx) => {
      // An approved call is announced again by the request that runs it.
      for (const { toolCalls } of ctx.messages) {
        if (toolCalls === undefined) {
          continue;
        }
        for (const { id } of toolCalls) {
          seenCallIds.add(id);
        }
      }
    },
    onChunk: (_ctx, chunk) => {
      if (
        chunk.type !== EventType.TOOL_CALL_START ||
        seenCallIds.has(chunk.toolCallId)
      ) {
        return;
      }
      seenCallIds.add(chunk.toolCallId);
      record(calledToolName(chunk.toolCallName), "model");
    },
    onAfterToolCall: (_ctx, { result }) => {
      const ledger = readChatStepLedger(result);
      if (ledger === null) {
        return;
      }
      for (const { tool } of ledger.calls) {
        record(tool, "script");
      }
    },
  };
};
