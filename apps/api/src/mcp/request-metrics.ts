import { contextStore } from "@/api/lib/async-context/context-stores";
import { currentQueryCount } from "@/api/lib/db-query-counter";
import { emitMcpRequestMetric } from "@/api/lib/observability/request-metrics";
import type { McpMode, McpTransport } from "@/api/mcp/constants";
import type { McpToolAudience } from "@/api/mcp/gateway/mode-policy";
import { classifyMcpMetricToolName } from "@/api/mcp/metric-tool-name";
import { mcpToolLatencyBudgetMs } from "@/api/mcp/tool-latency-budgets";

const MCP_METHODS = [
  "initialize",
  "notifications/initialized",
  "ping",
  "prompts/get",
  "prompts/list",
  "resources/list",
  "resources/read",
  "tools/call",
  "tools/list",
] as const;

export type McpMetricMethod = (typeof MCP_METHODS)[number] | "unknown";
export type McpMetricPhase =
  "auth" | "context" | "server_build" | "tool_projection" | "dispatch";

const isMcpMetricMethod = (value: string): value is McpMetricMethod =>
  MCP_METHODS.some((method) => method === value);

export const normalizeMcpMetricMethod = (
  value: string | null,
): McpMetricMethod =>
  value !== null && isMcpMetricMethod(value) ? value : "unknown";

type McpRequestMetricState = {
  startedAt: number;
  startedQueries: number;
  method: McpMetricMethod;
  mode: McpMode;
  path: McpTransport;
  toolName?: string;
  capabilityId?: string;
  requestBytes?: number;
  phases: Record<McpMetricPhase, number>;
  activePhase: McpMetricPhase | undefined;
  overlap: boolean;
  slotWaitMs: number | undefined;
};

export type { McpTransport };

const phaseStore = contextStore<McpRequestMetricState>("mcp.request-metrics");

const emptyPhases = (): Record<McpMetricPhase, number> => ({
  auth: 0,
  context: 0,
  server_build: 0,
  tool_projection: 0,
  dispatch: 0,
});

export const measureMcpPhase = async <T>(
  phase: McpMetricPhase,
  run: () => T | Promise<T>,
): Promise<T> => {
  const state = phaseStore.getStore();
  if (state === undefined) {
    return await run();
  }
  if (state.activePhase !== undefined) {
    // Telemetry must not change request behavior. Keep the outer measurement,
    // flag the record, and run nested work without charging it twice.
    state.overlap = true;
    return await run();
  }
  state.activePhase = phase;
  const startedAt = performance.now();
  try {
    return await run();
  } finally {
    state.phases[phase] += performance.now() - startedAt;
    state.activePhase = undefined;
  }
};

export const addMcpPhaseDuration = (
  phase: McpMetricPhase,
  durationMs: number,
): void => {
  const state = phaseStore.getStore();
  if (state !== undefined) {
    state.phases[phase] += durationMs;
  }
};

/** Add to the request's wait for a public-read slot. */
export const addMcpSlotWait = (waitedMs: number): void => {
  const state = phaseStore.getStore();
  if (state !== undefined) {
    state.slotWaitMs = (state.slotWaitMs ?? 0) + waitedMs;
  }
};

/**
 * The `performance.now()` at which the observed MCP request began, the start
 * its latency budget is judged from; undefined outside an observed request.
 */
export const mcpRequestStartedAt = (): number | undefined =>
  phaseStore.getStore()?.startedAt;

export const setMcpMetricProtocolPath = (path: "legacy" | "modern"): void => {
  const state = phaseStore.getStore();
  if (state !== undefined) {
    state.path = path;
  }
};

/** The request-local protocol leg, when tool execution is inside HTTP admission. */
export const currentMcpMetricTransport = (): McpTransport =>
  phaseStore.getStore()?.path ?? "unknown";

export const setMcpMetricParsedMethod = (method: string): void => {
  const state = phaseStore.getStore();
  if (state?.method !== "unknown") {
    return;
  }
  state.method = normalizeMcpMetricMethod(method);
};

export const setMcpMetricToolName = (
  toolName: string,
  audience: McpToolAudience,
): void => {
  const state = phaseStore.getStore();
  if (state !== undefined) {
    state.toolName = classifyMcpMetricToolName(toolName, audience);
  }
};

/** The catalog id of the capability the request's tool call resolved to. */
export const setMcpMetricCapabilityId = (capabilityId: string): void => {
  const state = phaseStore.getStore();
  if (state !== undefined) {
    state.capabilityId = capabilityId;
  }
};

/** The body size the transport metered while reading the request. */
export const setMcpMetricRequestBytes = (bytes: number): void => {
  const state = phaseStore.getStore();
  if (state !== undefined) {
    state.requestBytes = bytes;
  }
};

/** Undefined outside an observed request, or before its body was read. */
export const currentMcpRequestBytes = (): number | undefined =>
  phaseStore.getStore()?.requestBytes;

export const observeMcpRequest = async <T>({
  method,
  mode,
  run,
}: {
  method: string | null;
  mode: McpMode;
  run: () => Promise<T>;
}): Promise<T> => {
  const state: McpRequestMetricState = {
    startedAt: performance.now(),
    startedQueries: currentQueryCount() ?? 0,
    method: normalizeMcpMetricMethod(method),
    mode,
    path: "unknown",
    phases: emptyPhases(),
    activePhase: undefined,
    overlap: false,
    slotWaitMs: undefined,
  };
  return await phaseStore.run(state, async () => {
    try {
      return await run();
    } finally {
      emitMcpRequestMetric({
        method: state.method,
        mode: state.mode,
        path: state.path,
        overlap: state.overlap,
        ...(state.toolName === undefined
          ? {}
          : {
              toolName: state.toolName,
              ...(state.method === "tools/call"
                ? { latencyBudgetMs: mcpToolLatencyBudgetMs(state.toolName) }
                : {}),
            }),
        ...(state.capabilityId === undefined
          ? {}
          : { capabilityId: state.capabilityId }),
        ...(state.requestBytes === undefined
          ? {}
          : { requestBytes: state.requestBytes }),
        phases: state.phases,
        ...(state.slotWaitMs === undefined
          ? {}
          : { slotWaitMs: state.slotWaitMs }),
        queryCount: Math.max(
          0,
          (currentQueryCount() ?? state.startedQueries) - state.startedQueries,
        ),
        totalMs: performance.now() - state.startedAt,
      });
    }
  });
};
