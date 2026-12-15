import type { CallToolResult } from "@modelcontextprotocol/server";
import { panic, Result } from "better-result";
import { AsyncLocalStorage } from "node:async_hooks";

import { getServerAnalytics } from "@/api/lib/analytics/client";
import {
  type McpInternalErrorClass,
  type McpToolCalledProperties,
  SERVER_ANALYTICS_EVENTS,
} from "@/api/lib/analytics/server-analytics";
import { productUsagePrincipal } from "@/api/lib/auth/principal-audience";
import { getReviewAccountConfig } from "@/api/lib/auth/review-account";
import {
  FetchBoundaryError,
  TimeoutError,
} from "@/api/lib/errors/tagged-errors";
import { withExceptionScope } from "@/api/lib/observability/exception-scope";
import { reportEmitFailure } from "@/api/lib/observability/failure-shadow";
import { logger } from "@/api/lib/observability/logger";
import { runWithPublicReadSlotWaitSink } from "@/api/lib/rate-limit/mcp-public-read-admission";
import type { McpMode } from "@/api/mcp/constants";
import type { McpRequestContext } from "@/api/mcp/context";
import { isMcpErrorCode } from "@/api/mcp/error-codes";
import { classifyMcpMetricToolName } from "@/api/mcp/metric-tool-name";
import {
  addMcpSlotWait,
  currentMcpMetricTransport,
} from "@/api/mcp/request-metrics";
import { getStaticMcpToolDefinition } from "@/api/mcp/static-tool-definitions";
import {
  getMcpToolCallAnalyticsOutcome,
  getMcpToolCallOutcome,
  type McpToolCallAnalyticsOutcome,
  type McpToolCallOutcome,
  readToolErrorEnvelope,
} from "@/api/mcp/tool-call-outcome";
import {
  type McpToolCallPhases,
  roundedMcpToolCallPhases,
  runWithMcpToolCallPhases,
} from "@/api/mcp/tool-call-phases";

type ObserveMcpToolCallOptions = {
  context: McpRequestContext;
  mode: McpMode;
  toolName: string;
  run: () => Promise<CallToolResult>;
};

const activeCall = new AsyncLocalStorage<
  Omit<ObserveMcpToolCallOptions, "run">
>();

const classifyInternalError = (error: unknown): McpInternalErrorClass => {
  if (error instanceof TimeoutError) {
    return "timeout";
  }
  if (error instanceof FetchBoundaryError) {
    return "upstream";
  }
  return "unknown";
};

const captureMcpToolCalled = ({
  context,
  mode,
  toolName,
  durationMs,
  resultOutcome,
  thrownError,
}: Omit<ObserveMcpToolCallOptions, "run"> & {
  durationMs: number;
  resultOutcome: McpToolCallAnalyticsOutcome;
  thrownError?: unknown;
}): void => {
  const principal = productUsagePrincipal(context, getReviewAccountConfig());
  if (principal === null) {
    return;
  }
  const base = {
    tool: classifyMcpMetricToolName(toolName, mode),
    mode,
    duration_ms: Math.max(0, Math.round(durationMs)),
    credential_type: context.sessionCredentialType ?? "unspecified",
    transport: currentMcpMetricTransport(),
  } as const;
  const properties: McpToolCalledProperties = (() => {
    switch (resultOutcome.outcome) {
      case "ok":
      case "still_running":
      case "tool_error":
        return { ...base, outcome: resultOutcome.outcome };
      case "refused":
        return {
          ...base,
          outcome: resultOutcome.outcome,
          error_code: resultOutcome.errorCode,
        };
      case "internal_error":
        return {
          ...base,
          outcome: resultOutcome.outcome,
          error_class: classifyInternalError(thrownError),
        };
      default: {
        resultOutcome satisfies never;
        return panic("Unhandled MCP tool analytics outcome");
      }
    }
  })();

  // Product analytics is queued synchronously by the adapter. Treat even a
  // broken replacement as telemetry-only: it cannot replace the tool result.
  const sent = Result.try({
    try: () =>
      getServerAnalytics().capture({
        distinctId: principal.distinctId,
        event: SERVER_ANALYTICS_EVENTS.mcpToolCalled,
        groups: { organization: principal.organizationId },
        properties,
      }),
    catch: (cause) => cause,
  });
  if (sent.isErr()) {
    reportEmitFailure("capture", sent.error);
  }
};

/**
 * What a refused call refused: the envelope's code and the declared arguments
 * its issues name. Only argument names the tool declares are logged, never an
 * issue's message, a nested key or an undeclared key a caller sent, so the
 * line carries no input value.
 */
const describeRefusal = ({
  result,
  toolName,
  mode,
}: {
  result: CallToolResult;
  toolName: string;
  mode: McpMode;
}) => {
  const envelope = readToolErrorEnvelope(result);
  if (envelope === undefined) {
    // A failure without the typed envelope still says so: an absent code
    // reads as a logging gap, not as a tool answering in plain text.
    return result.isError === true ? { "error.code": "unknown" } : undefined;
  }
  const declared = Object.keys(
    getStaticMcpToolDefinition(toolName, mode)?.inputSchema.properties ?? {},
  );
  const fields = [
    ...new Set(
      envelope.issuePaths.flatMap((path) => {
        const root = path.split(".").at(0) ?? "";
        return declared.includes(root) ? [root] : [];
      }),
    ),
  ];
  return {
    "error.code": isMcpErrorCode(envelope.code) ? envelope.code : "unknown",
    ...(fields.length === 0 ? {} : { refused_fields: fields.join(",") }),
  };
};

/** Transport admission and execution share one observation; direct dispatch owns its own. */
export const observeMcpToolCall = async ({
  context,
  mode,
  toolName,
  run,
}: ObserveMcpToolCallOptions): Promise<CallToolResult> => {
  const active = activeCall.getStore();
  if (
    active?.context === context &&
    active.mode === mode &&
    active.toolName === toolName
  ) {
    return await run();
  }
  const tool = classifyMcpMetricToolName(toolName, mode);
  return await withExceptionScope(
    { type: "handler", handlerId: `mcp.tool.${mode}.${tool}` },
    async () =>
      await activeCall.run({ context, mode, toolName }, async () => {
        const startedAt = performance.now();
        let resultOutcome: McpToolCallAnalyticsOutcome = {
          outcome: "internal_error",
        };
        let outcome: McpToolCallOutcome = "internal_error";
        let thrownError: unknown;
        let refusal: ReturnType<typeof describeRefusal>;
        // Undefined for a call that asked for no public-read slot.
        let slotWaitMs: number | undefined;
        // Filled only by a tool that times its phases.
        const phases: McpToolCallPhases = {};
        try {
          const result = await runWithMcpToolCallPhases(
            phases,
            async () =>
              await runWithPublicReadSlotWaitSink((waitedMs) => {
                slotWaitMs = (slotWaitMs ?? 0) + waitedMs;
                addMcpSlotWait(waitedMs);
              }, run),
          );
          outcome = getMcpToolCallOutcome(result);
          resultOutcome = getMcpToolCallAnalyticsOutcome(result);
          refusal = describeRefusal({ result, toolName, mode });
          return result;
        } catch (error) {
          thrownError = error;
          throw error;
        } finally {
          const durationMs = performance.now() - startedAt;
          logger.info("mcp.tool_call.completed", {
            event: "mcp_tool_call",
            tool,
            mode,
            outcome,
            duration_ms: durationMs,
            ...(slotWaitMs === undefined
              ? {}
              : { slot_wait_ms: Math.round(slotWaitMs) }),
            ...roundedMcpToolCallPhases(phases),
            ...refusal,
          });
          captureMcpToolCalled({
            context,
            mode,
            toolName,
            durationMs,
            resultOutcome,
            ...(thrownError === undefined ? {} : { thrownError }),
          });
        }
      }),
  );
};
