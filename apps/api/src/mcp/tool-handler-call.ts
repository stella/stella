import { panic, Result } from "better-result";

import { PUBLIC_READ_STATEMENT_TIMEOUT_MS } from "@/api/db/shared-pool-timeouts";
import { runWithSearchCallerSlotWait } from "@/api/handlers/case-law/decisions/search-telemetry";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/errors/action-admission-error";
import { runAsCorpusSearchCaller } from "@/api/lib/legal-search/corpus-index-admission";
import {
  getPublicReadStatementTimeoutMs,
  runWithPublicReadScope,
} from "@/api/lib/legal-search/public-read-timeout-context";
import {
  remainingRequestBudgetMs,
  runAfterSlotWait,
  runWithinRequestLatencyBudget,
} from "@/api/lib/load/request-latency-budget";
import {
  mcpPublicReadCallerKey,
  reportPublicReadSlotWait,
  withMcpPublicReadAdmission,
} from "@/api/lib/rate-limit/mcp-public-read-admission";
import type { McpRequestContext } from "@/api/mcp/context";
import { requestSlotWait } from "@/api/mcp/public-read-request";
import { MCP_PUBLIC_CORPUS_CLASS } from "@/api/mcp/static-tool-definitions";
import { mcpToolLatencyBudgetMs } from "@/api/mcp/tool-latency-budgets";
import type { InternalToolErrorResult } from "@/api/mcp/tool-types";
import {
  internalFailureResult,
  structuredErrorResult,
} from "@/api/mcp/tool-utils";

/** Each public-corpus tool's statement budget, by tool name. */
const corpusStatementBudgetMs: ReadonlyMap<string, number> = new Map(
  Object.entries(MCP_PUBLIC_CORPUS_CLASS).map(([name, corpusClass]) => [
    name,
    PUBLIC_READ_STATEMENT_TIMEOUT_MS[corpusClass],
  ]),
);

type ToolHandlerCallOptions<R> = {
  toolName: string;
  caller: Pick<McpRequestContext, "organizationId" | "userId" | "clientId">;
  /** The request's own cancellation, when the entry point has one. */
  signal: AbortSignal | undefined;
  admit: typeof withMcpPublicReadAdmission;
  run: () => Promise<R>;
  /** The answer to a call the envelope refused or its scope failed. */
  failed: (error: unknown) => R;
};

/**
 * Run a tool's handler as every entry point must: the MCP server, Chat and a
 * Chat MCP App alike. A public-corpus tool runs inside its latency budget,
 * under one of its caller's slots, and in a public-read scope that ends with
 * the slot; any other tool runs as it is. The MCP server opens the budget at
 * the request's start; an entry point that opened none gets the tool's own
 * budget from now.
 */
export const runToolHandlerCall = async <R>({
  toolName,
  caller,
  signal,
  admit,
  run,
  failed,
}: ToolHandlerCallOptions<R>): Promise<R> => {
  const statementBudgetMs = corpusStatementBudgetMs.get(toolName);
  // Only this function opens a public-read scope, so an open one means the
  // call already holds its slot.
  if (
    statementBudgetMs === undefined ||
    getPublicReadStatementTimeoutMs() !== undefined
  ) {
    return await run();
  }
  const admitted = async (): Promise<R> => {
    let waitedMs = 0;
    const outcome = await admit({
      caller,
      signal,
      wait: requestSlotWait(),
      onWaited: (ms) => {
        waitedMs = ms;
        reportPublicReadSlotWait(ms);
      },
      run: async (slotSignal) =>
        await runAsCorpusSearchCaller(
          mcpPublicReadCallerKey(caller),
          async () =>
            await runWithSearchCallerSlotWait(
              waitedMs,
              async () =>
                await runWithPublicReadScope(
                  { budgetMs: statementBudgetMs, signal: slotSignal },
                  async () => await runAfterSlotWait(waitedMs, run),
                ),
            ),
        ),
    });
    if (Result.isError(outcome)) {
      return failed(outcome.error);
    }
    switch (outcome.value.status) {
      case "leased":
      case "degraded":
        return Result.isOk(outcome.value.value)
          ? outcome.value.value.value
          : failed(outcome.value.value.error);
      default:
        outcome.value satisfies never;
        return panic("Unhandled public-read admission outcome");
    }
  };
  return remainingRequestBudgetMs() === undefined
    ? await runWithinRequestLatencyBudget(
        { label: toolName, budgetMs: mcpToolLatencyBudgetMs(toolName) },
        admitted,
      )
    : await admitted();
};

/**
 * How Chat and a Chat MCP App run a tool in the envelope. A chat turn
 * outlives its request, so the call ends at the tool's deadline rather than
 * with the request; a refused slot answers the structured busy refusal the
 * MCP server answers, anything else an internal failure.
 */
export const chatToolCallEnvelope = (
  context: Pick<
    McpRequestContext,
    "organizationId" | "userId" | "clientId" | "testDependencies"
  >,
  toolName: string,
) => ({
  toolName,
  caller: context,
  signal: undefined,
  admit:
    context.testDependencies?.admitPublicRead ?? withMcpPublicReadAdmission,
  failed: (error: unknown): InternalToolErrorResult =>
    ActionAdmissionError.is(error)
      ? structuredErrorResult(actionAdmissionRefusal(error))
      : internalFailureResult(error, `chat.${toolName}`),
});
