import { contextStore } from "@/api/lib/async-context/context-stores";

/**
 * The phases a tool may time for its call's log line, by the field each one
 * fills. Durations only: a phase never names an input or a result.
 */
export const MCP_TOOL_CALL_PHASE = {
  /** The caller's own matters, read for a compatibility search. */
  matter: "matter_ms",
  /** The public corpus answer a compatibility search waited for. */
  corpus: "corpus_ms",
  /** Case-law decisions across the corpus countries, inside `corpus`. */
  decisions: "decisions_ms",
  /** Statutes across the corpus countries, inside `corpus`, beside `decisions`. */
  statutes: "statutes_ms",
} as const;

export type McpToolCallPhase =
  (typeof MCP_TOOL_CALL_PHASE)[keyof typeof MCP_TOOL_CALL_PHASE];

export type McpToolCallPhases = Partial<Record<McpToolCallPhase, number>>;

const phaseSink = contextStore<McpToolCallPhases>("mcp.tool-call-phases");

/**
 * Run a tool call with the phases it times collected into `phases`. A phase
 * timed more than once in one call adds up.
 */
export const runWithMcpToolCallPhases = <T>(
  phases: McpToolCallPhases,
  fn: () => T,
): T => phaseSink.run(phases, fn);

/**
 * Time `run` as `phase` of the current tool call. Outside a call, or in work
 * that outlives it, the time goes nowhere. A run that fails took its time too.
 */
export const timeMcpToolCallPhase = async <T>(
  phase: McpToolCallPhase,
  run: () => Promise<T>,
): Promise<T> => {
  const phases = phaseSink.getStore();
  const startedAt = performance.now();
  try {
    return await run();
  } finally {
    if (phases !== undefined) {
      phases[phase] = (phases[phase] ?? 0) + (performance.now() - startedAt);
    }
  }
};

/** The collected phases as whole milliseconds, for the call's log line. */
export const roundedMcpToolCallPhases = (
  phases: McpToolCallPhases,
): McpToolCallPhases =>
  Object.fromEntries(
    Object.entries(phases).map(([phase, ms]) => [phase, Math.round(ms)]),
  );
