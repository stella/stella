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
