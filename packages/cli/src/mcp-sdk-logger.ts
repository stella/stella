// Where the MCP SDK's own diagnostics go. The SDK defaults to `console`, and
// `console.debug` writes to stdout, which carries command output that
// scripts and agents parse. Warnings (a tool left out of tools/list for an
// invalid declaration, for one) go to stderr with the CLI's prefix, like the
// CLI's other notices; debug notes are dropped.

import type { SdkLogger } from "@modelcontextprotocol/client";
import { Result } from "better-result";

/** The minimal process surface the logger writes to. */
export type McpSdkLogSink = { write: (text: string) => void };

const describe = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Error) {
    return value.message;
  }
  // A value with no JSON form (a cycle, a BigInt) or no string form (a null
  // prototype, a throwing toString) is still named rather than dropped.
  const json = Result.try(() => JSON.stringify(value));
  if (Result.isOk(json) && json.value !== undefined) {
    return json.value;
  }
  return Result.try(() => String(value)).unwrapOr(
    Object.prototype.toString.call(value),
  );
};

export const createMcpSdkLogger = (sink: McpSdkLogSink): SdkLogger => ({
  warn: (...args: unknown[]) => {
    sink.write(`stella: ${args.map(describe).join(" ")}\n`);
  },
});

export const mcpSdkLogger: SdkLogger = createMcpSdkLogger({
  write: (text) => process.stderr.write(text),
});
