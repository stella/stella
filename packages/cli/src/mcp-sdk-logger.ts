// Where the MCP SDK's own diagnostics go. The SDK defaults to `console`, and
// `console.debug` writes to stdout, which carries command output that
// scripts and agents parse. Warnings (a tool left out of tools/list for an
// invalid declaration, for one) go to stderr with the CLI's prefix, like the
// CLI's other notices; debug notes are dropped.

import type { SdkLogger } from "@modelcontextprotocol/client";
import { Result } from "better-result";

/** The minimal process surface the logger writes to. */
export type McpSdkLogSink = { write: (text: string) => void };

/** A reading that may throw (a getter, toJSON, toString), as text or none. */
const attempt = (read: () => string | undefined): string | undefined =>
  Result.try({ try: read, catch: () => undefined }).unwrapOr(undefined);

// A value with no JSON form (a cycle, a BigInt), no string form (a null
// prototype, a throwing toString) or hostile getters is still named rather
// than dropped: every reading falls through to the next, then to its type.
const describe = (value: unknown): string =>
  typeof value === "string"
    ? value
    : (attempt(() => (value instanceof Error ? value.message : undefined)) ??
      attempt(() => JSON.stringify(value)) ??
      attempt(() => String(value)) ??
      attempt(() => Object.prototype.toString.call(value)) ??
      `[${typeof value}]`);

export const createMcpSdkLogger = (sink: McpSdkLogSink): SdkLogger => ({
  warn: (...args: unknown[]) => {
    sink.write(`stella: ${args.map(describe).join(" ")}\n`);
  },
});

export const mcpSdkLogger: SdkLogger = createMcpSdkLogger({
  write: (text) => {
    process.stderr.write(text);
  },
});
