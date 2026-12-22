import { contextStore } from "@/api/lib/async-context/context-stores";

/** The catalog capability a capability executor's call resolved to, if any. */
export type McpToolCallCapability = { id?: string };

const capabilitySink = contextStore<McpToolCallCapability>(
  "mcp.tool-call-capability",
);

/** Run a tool call with the capability it resolves recorded into `capability`. */
export const runWithMcpToolCallCapability = <T>(
  capability: McpToolCallCapability,
  fn: () => T,
): T => capabilitySink.run(capability, fn);

/**
 * Attribute the current tool call to a capability. Takes the resolved catalog
 * entry, never the id the caller sent: an unresolved id is caller text and
 * must not reach telemetry. Outside a call it goes nowhere.
 */
export const recordMcpToolCallCapability = (entry: {
  readonly id: string;
}): void => {
  const capability = capabilitySink.getStore();
  if (capability !== undefined) {
    capability.id = entry.id;
  }
};
