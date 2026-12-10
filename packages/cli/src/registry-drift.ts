// The one registry divergence a command reports: the curated command being
// invoked exists in this CLI build, but the server no longer lists its tool.

import { panic } from "better-result";

import { MCP_CAPABILITY_EXECUTORS } from "./generated/mcp-contract.js";
import type { RegistryDelta } from "./registry-cache.js";
import type { RouteNode } from "./route-types.js";
import { commandUnavailableMessage } from "./unavailable-command.js";

/** The leading positional tokens of `argv`: the command path stricli routes on. */
const commandPathFromArgv = (argv: readonly string[]): readonly string[] => {
  const segments: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith("-")) {
      break;
    }
    segments.push(arg);
  }
  return segments;
};

const nodeAtPath = (
  tree: RouteNode,
  segments: readonly string[],
): RouteNode | undefined => {
  let node: RouteNode = tree;
  for (const segment of segments) {
    if (node.kind !== "route") {
      return undefined;
    }
    const child = Object.hasOwn(node.children, segment)
      ? node.children[segment]
      : undefined;
    if (child === undefined) {
      return undefined;
    }
    node = child;
  }
  return node;
};

/** The tool a command path dispatches through, or `undefined` for a group. */
const toolNameAt = (
  tree: RouteNode,
  segments: readonly string[],
): string | undefined => {
  const node = nodeAtPath(tree, segments);
  if (node === undefined) {
    return undefined;
  }
  switch (node.kind) {
    case "leaf":
      return node.spec.toolName;
    case "capability-leaf":
      return MCP_CAPABILITY_EXECUTORS[node.spec.access];
    case "route":
      return undefined;
    default: {
      node satisfies never;
      return panic(`Unhandled route node: ${String(node)}`);
    }
  }
};

/**
 * The error for the one case where drift is not background noise: the command
 * being invoked exists in this CLI build but its tool is gone from the
 * server's registry. Without this the rebuilt tree simply lacks the leaf and
 * stricli reports "unknown command", which sends the caller looking for a typo
 * in a command that is spelled correctly.
 *
 * `baked` is the built-in tree, not the rebuilt one: the rebuilt tree is
 * exactly where the command is missing.
 */
export const removedCommandError = ({
  argv,
  baked,
  delta,
}: {
  argv: readonly string[];
  baked: RouteNode;
  delta: RegistryDelta;
}): string | undefined => {
  if (delta.removed.length === 0) {
    return undefined;
  }
  const segments = commandPathFromArgv(argv);
  if (segments.length === 0) {
    return undefined;
  }
  const toolName = toolNameAt(baked, segments);
  if (toolName === undefined || !delta.removed.includes(toolName)) {
    return undefined;
  }
  const command = segments.join(" ");
  return `${commandUnavailableMessage({ type: "unknown-to-server", command })}\n`;
};
