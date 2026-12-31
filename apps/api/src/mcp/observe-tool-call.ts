import type { CallToolResult } from "@modelcontextprotocol/server";
import { panic, Result } from "better-result";

import {
  AGENT_INPUT_REFUSAL_REASON,
  isAgentInputRefusalReason,
} from "@stll/agent-input";

import { getServerAnalytics } from "@/api/lib/analytics/client";
import {
  type McpInternalErrorClass,
  type McpToolCalledProperties,
  SERVER_ANALYTICS_EVENTS,
} from "@/api/lib/analytics/server-analytics";
import { contextStore } from "@/api/lib/async-context/context-stores";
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
import { isRecord } from "@/api/lib/type-guards";
import type { McpMode } from "@/api/mcp/constants";
import type { McpRequestContext } from "@/api/mcp/context";
import { isMcpErrorCode, type McpErrorCode } from "@/api/mcp/error-codes";
import type { McpToolAudience } from "@/api/mcp/gateway/mode-policy";
import { classifyMcpMetricToolName } from "@/api/mcp/metric-tool-name";
import {
  addMcpSlotWait,
  currentMcpMetricTransport,
  currentMcpRequestBytes,
  setMcpMetricCapabilityId,
} from "@/api/mcp/request-metrics";
import {
  ALL_MCP_TOOL_DEFINITIONS,
  getServedMcpToolDefinition,
} from "@/api/mcp/static-tool-definitions";
import {
  type McpToolCallCapability,
  runWithMcpToolCallCapability,
} from "@/api/mcp/tool-call-capability";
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

const activeCall =
  contextStore<Omit<ObserveMcpToolCallOptions, "run">>("mcp.active-call");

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
  slotWaitMs,
  resultOutcome,
  thrownError,
}: Omit<ObserveMcpToolCallOptions, "run"> & {
  durationMs: number;
  slotWaitMs: number | undefined;
  resultOutcome: McpToolCallAnalyticsOutcome;
  thrownError?: unknown;
}): void => {
  const principal = productUsagePrincipal(context, getReviewAccountConfig());
  if (principal === null) {
    return;
  }
  const base = {
    tool: classifyMcpMetricToolName(toolName, { mode, session: context }),
    mode,
    duration_ms: Math.max(0, Math.round(durationMs)),
    slot_wait_ms: Math.round(slotWaitMs ?? 0),
    credential_type: context.sessionCredentialType ?? "unspecified",
    transport: currentMcpMetricTransport(),
  } as const;
  const properties: McpToolCalledProperties = (() => {
    switch (resultOutcome.outcome) {
      case "ok":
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

/** Every property name a tool's input schema declares, at any depth. */
const declaredPropertyNames = (
  schema: unknown,
  names = new Set<string>(),
): Set<string> => {
  if (!isRecord(schema)) {
    return names;
  }
  const properties = schema["properties"];
  if (isRecord(properties)) {
    for (const [name, property] of Object.entries(properties)) {
      names.add(name);
      declaredPropertyNames(property, names);
    }
  }
  declaredPropertyNames(schema["items"], names);
  for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = schema[keyword];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        declaredPropertyNames(branch, names);
      }
    }
  }
  return names;
};

let registryDeclaredNames: ReadonlySet<string> | undefined;

/**
 * Every property name a static tool declares, at any depth. Tenant-defined
 * tools are left out: their names are tenant text.
 */
const getRegistryDeclaredNames = (): ReadonlySet<string> => {
  if (registryDeclaredNames === undefined) {
    const names = new Set<string>();
    for (const { inputSchema } of ALL_MCP_TOOL_DEFINITIONS) {
      declaredPropertyNames(inputSchema, names);
    }
    registryDeclaredNames = names;
  }
  return registryDeclaredNames;
};

const ROOT_FIELD = "(root)";
const UNDECLARED_FIELD = "(undeclared)";
const UNCLASSIFIED_REASON = "unclassified";
// Not `:` or `=`: the log sanitizer drops a whole value in which a label
// such as `query` precedes either, and `query` is a common argument name.
const REASON_SEPARATOR = "/";

/**
 * The field a refused issue names, as tokens the server owns: names some
 * static tool declares (a flat `eli` sent beside the `items[]` that holds it,
 * a key another tool takes), the root, or `(undeclared)`. An unknown
 * parameter keeps its parent path, so `source.query` says where the key was
 * sent; any other issue names its top-level argument. A key no tool declares
 * is caller text, so it is never logged as itself.
 */
const refusedFieldToken = ({
  path,
  reason,
  declared,
}: {
  path: string;
  reason: string;
  declared: ReadonlySet<string>;
}): string => {
  const segments = path
    .split(".")
    .map((segment) => segment.replace(/\[\]$/u, ""))
    .filter((segment) => segment.length > 0 && !/^\d+$/u.test(segment));
  const named =
    reason === AGENT_INPUT_REFUSAL_REASON.unknownParameter
      ? segments
      : segments.slice(0, 1);
  const tokens: string[] = [];
  for (const segment of named) {
    if (!declared.has(segment)) {
      tokens.push(UNDECLARED_FIELD);
      break;
    }
    tokens.push(segment);
  }
  return tokens.length === 0 ? ROOT_FIELD : tokens.join(".");
};

/**
 * The refusal attributes of an `mcp_tool_call` line. A validation refusal
 * always says why: its reasons are required, never left out.
 */
type McpToolCallRefusal =
  | {
      "error.code": "validation_error";
      refused_fields?: string;
      refused_reasons: string;
    }
  | {
      "error.code": Exclude<McpErrorCode, "validation_error"> | "unknown";
      refused_fields?: string;
    };

/**
 * What a refused call refused: the envelope's code, the declared arguments
 * its issues name, and on a validation_error per refused field the closed
 * reason. Only server-owned tokens are logged (names a static tool declares,
 * the closed reasons), never an issue's message, a key no tool declares or a
 * reason the set does not hold, so the line carries no input value. This is
 * the one place every tool's refusals are described, so every tool reports
 * the same way.
 */
const describeRefusal = ({
  result,
  toolName,
  audience,
}: {
  result: CallToolResult;
  toolName: string;
  audience: McpToolAudience;
}): McpToolCallRefusal | undefined => {
  const envelope = readToolErrorEnvelope(result);
  if (envelope === undefined) {
    // A failure without the typed envelope still says so: an absent code
    // reads as a logging gap, not as a tool answering in plain text.
    return result.isError === true ? { "error.code": "unknown" } : undefined;
  }
  const inputSchema = getServedMcpToolDefinition(
    toolName,
    audience,
  )?.inputSchema;
  const topLevel = Object.keys(inputSchema?.properties ?? {});
  const declared = getRegistryDeclaredNames();
  const refused = envelope.issues.map(({ path, reason }) => {
    const closed = isAgentInputRefusalReason(reason)
      ? reason
      : UNCLASSIFIED_REASON;
    return {
      field: refusedFieldToken({ path, reason: closed, declared }),
      reason: closed,
    };
  });
  const fields = [
    ...new Set(
      refused.flatMap(({ field }) => {
        const argument = field.split(".").at(0) ?? "";
        return topLevel.includes(argument) ? [argument] : [];
      }),
    ),
  ];
  const reasons = [
    ...new Set(
      refused.map(
        ({ field, reason }) => `${field}${REASON_SEPARATOR}${reason}`,
      ),
    ),
  ];
  const refusedFields =
    fields.length === 0 ? {} : { refused_fields: fields.join(",") };
  const code = isMcpErrorCode(envelope.code) ? envelope.code : "unknown";
  if (code !== "validation_error") {
    return { "error.code": code, ...refusedFields };
  }
  return {
    "error.code": code,
    ...refusedFields,
    // No readable issue still leaves a reason, so a gap shows as a value.
    refused_reasons:
      reasons.length === 0
        ? `${ROOT_FIELD}${REASON_SEPARATOR}${UNCLASSIFIED_REASON}`
        : reasons.join(","),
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
  const tool = classifyMcpMetricToolName(toolName, { mode, session: context });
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
        // Filled only by a capability executor that resolved its capability.
        const capability: McpToolCallCapability = {};
        try {
          const result = await runWithMcpToolCallPhases(
            phases,
            async () =>
              await runWithMcpToolCallCapability(
                capability,
                async () =>
                  await runWithPublicReadSlotWaitSink((waitedMs) => {
                    slotWaitMs = (slotWaitMs ?? 0) + waitedMs;
                    addMcpSlotWait(waitedMs);
                  }, run),
              ),
          );
          outcome = getMcpToolCallOutcome(result);
          resultOutcome = getMcpToolCallAnalyticsOutcome(result);
          refusal = describeRefusal({
            result,
            toolName,
            audience: { mode, session: context },
          });
          return result;
        } catch (error) {
          thrownError = error;
          throw error;
        } finally {
          const durationMs = Math.max(
            0,
            performance.now() - startedAt - (slotWaitMs ?? 0),
          );
          const requestBytes = currentMcpRequestBytes();
          if (capability.id !== undefined) {
            setMcpMetricCapabilityId(capability.id);
          }
          logger.info("mcp.tool_call.completed", {
            event: "mcp_tool_call",
            tool,
            mode,
            outcome,
            duration_ms: durationMs,
            ...(capability.id === undefined
              ? {}
              : { capability_id: capability.id }),
            ...(requestBytes === undefined
              ? {}
              : { request_bytes: requestBytes }),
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
            slotWaitMs,
            resultOutcome,
            ...(thrownError === undefined ? {} : { thrownError }),
          });
        }
      }),
  );
};
