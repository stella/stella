import { panic } from "better-result";

import { isWellFormedCapabilityId } from "../apps/api/scripts/lib/capability-catalog";

// The checked-in projection is generated and independently checked against
// the mounted handlers. Reject format drift instead of silently losing rows.
export const catalogWrites = (markdown: string) => {
  const ids = new Set<string>();
  const writes = new Map<string, "write" | "write, destructive">();
  for (const row of markdown.split("\n")) {
    if (row === "## Waived internal handlers") {
      break;
    }
    if (
      !row.startsWith("|") ||
      row.startsWith("| ---") ||
      row.startsWith("| Capability |")
    ) {
      continue;
    }
    const [, name, access] = row.split("|").map((cell) => cell.trim());
    const id = /^`([^`]+)`$/u.exec(name ?? "")?.at(1);
    if (!id || !isWellFormedCapabilityId(id) || ids.has(id)) {
      panic(`Unexpected capability row: ${row}`);
    }
    ids.add(id);
    switch (access) {
      case undefined:
        return panic("Missing capability access");
      case "read":
        break;
      case "write":
      case "write, destructive":
        writes.set(id, access);
        break;
      default:
        panic(`Unknown capability access: ${access}`);
    }
  }
  if (!writes.size) {
    panic("No write capabilities found");
  }
  return writes;
};

export const writeCapabilities = (markdown: string) => [
  ...catalogWrites(markdown).keys(),
];

/** The resource a capability writes: its id without the action. */
export const resourceOf = (capability: string) =>
  capability.split(".").slice(0, -1).join(".");

export const READ_METHOD = "GET";
const READ_ACTIONS: ReadonlySet<string> = new Set(["get", "list"]);

/**
 * Whether the capability only looks something up, whatever its handler tidies
 * on the way: a GET that is named so. Another GET may well start some work.
 */
export const isLookup = (capability: string, routes: readonly string[]) =>
  READ_ACTIONS.has(capability.split(".").at(-1) ?? "") &&
  routes.length > 0 &&
  routes.every((route) => route.startsWith(`${READ_METHOD} `));

/** Each write capability with its documented routes, as `METHOD /path`. */
export const capabilityRoutes = (markdown: string) => {
  const routes = new Map<string, string[]>(
    writeCapabilities(markdown).map((id) => [id, []]),
  );
  for (const line of markdown.split("\n")) {
    const id = /^\| `([^`]+)` \|/u.exec(line)?.at(1);
    const listed = id === undefined ? undefined : routes.get(id);
    if (listed === undefined) {
      continue;
    }
    const cell = line.split("|").at(-2) ?? "";
    for (const [, route] of cell.matchAll(/`([A-Z]+ \/[^`]+)`/gu)) {
      if (route !== undefined) {
        listed.push(route);
      }
    }
  }
  return routes;
};
