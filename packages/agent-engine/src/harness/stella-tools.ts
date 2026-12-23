import { Result, TaggedError } from "better-result";
import * as v from "valibot";

import type { DetachedRejectionSink } from "@stll/errors";
import { fetchWithTimeout } from "@stll/fetch";
import { readBodyJsonWithIdleDeadline } from "@stll/fetch/body-reader";

import type { StellaSandboxMcpBinding } from "../sandbox";
import type { HarnessTurnInput } from "./adapter";

/**
 * The tools the run's stella MCP server lists. `reads` are those whose own
 * MCP annotations say `readOnlyHint: true`, which run without asking where
 * the permission level asks about writes. Codex reads the hint itself; Claude
 * Code and ACP agents send a permission request without it, which is answered
 * from here.
 */
export type StellaTools = {
  /** `null` when the list could not be read. */
  all: ReadonlySet<string> | null;
  reads: ReadonlySet<string>;
};

/** The turn's start waits for the list, so a server that is away costs little. */
const LIST_TIMEOUT_MS = 5000;
const MAX_LIST_BYTES = 8 * 1024 * 1024;

const ToolsListSchema = v.object({
  result: v.object({
    tools: v.array(
      v.object({
        name: v.string(),
        annotations: v.optional(
          v.object({ readOnlyHint: v.optional(v.boolean()) }),
        ),
      }),
    ),
  }),
});

class StellaToolsError extends TaggedError("StellaToolsError")<{
  message: string;
  cause?: unknown;
}> {}

export type StellaToolsResult = Result<StellaTools, StellaToolsError>;

/**
 * The names of the tools the run's stella MCP server lists. The server lists
 * every tool at once; one it left for a later page would ask.
 */
export const listStellaTools = async (
  { url, token }: Pick<StellaSandboxMcpBinding, "url" | "token">,
  { timeoutMs = LIST_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<StellaToolsResult> =>
  await Result.tryPromise({
    try: async () => {
      const response = await fetchWithTimeout(url, {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        // One deadline for headers and body: the turn cannot start before it.
        timeout: { type: "total", ms: timeoutMs },
      });
      const body = await readBodyJsonWithIdleDeadline(response, {
        idleMs: timeoutMs,
        maxBytes: MAX_LIST_BYTES,
      });
      const { tools } = v.parse(ToolsListSchema, body).result;
      return {
        all: new Set(tools.map(({ name }) => name)),
        reads: new Set(
          tools
            .filter(({ annotations }) => annotations?.readOnlyHint === true)
            .map(({ name }) => name),
        ),
      };
    },
    catch: (cause) =>
      new StellaToolsError({
        message: "stella's tool list could not be read.",
        cause,
      }),
  });

/**
 * The stella tools a turn goes by. With no list none is known to only read,
 * and every call that may be stella's asks.
 */
export const knownStellaTools = async (
  { stellaTools }: Pick<HarnessTurnInput, "stellaTools">,
  onBackgroundError: DetachedRejectionSink,
): Promise<StellaTools> => {
  const listed = await stellaTools();
  if (Result.isOk(listed)) {
    return listed.value;
  }
  onBackgroundError(listed.error, "stellaTools.list");
  return { all: null, reads: new Set() };
};
