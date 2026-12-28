type ChatMemoryAttributionRole = "referenced" | "saved";

export type ChatMemoryAttributionRef = {
  memoryId: string;
  role: ChatMemoryAttributionRole;
};

type MemoryAttributionPart = {
  type: string;
  name?: string;
  state?: string;
  output?: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Stored chats still hold calls under the tool's earlier name. */
const isSearchMemoryToolName = (name: string | undefined): boolean =>
  name === "search_memory" || name === "search-memory";

const extractSearchMemoryIds = (output: unknown): string[] => {
  if (!isRecord(output)) {
    return [];
  }
  const results = output["results"];
  if (!Array.isArray(results)) {
    return [];
  }
  const ids: string[] = [];
  for (const item of results) {
    if (!isRecord(item)) {
      continue;
    }
    const memoryId = item["memoryId"];
    if (typeof memoryId === "string" && memoryId.length > 0) {
      ids.push(memoryId);
    }
  }
  return ids;
};

const extractRememberMemoryId = (output: unknown): string | null => {
  if (!isRecord(output) || output["status"] !== "saved") {
    return null;
  }
  const memoryId = output["memoryId"];
  return typeof memoryId === "string" && memoryId.length > 0 ? memoryId : null;
};

/**
 * Extracts unique memory IDs referenced or saved by an assistant message's
 * completed memory tool calls. Only IDs are taken from message history; the
 * popover resolves each row live through `GET /v1/memories/:memoryId` so
 * forgotten or walled memories render as unavailable rather than stale text.
 */
export const extractMessageMemoryReferences = (
  parts: readonly MemoryAttributionPart[],
): ChatMemoryAttributionRef[] => {
  const roleById = new Map<string, ChatMemoryAttributionRole>();

  for (const part of parts) {
    if (part.type !== "tool-call" || part.state !== "complete") {
      continue;
    }
    if (isSearchMemoryToolName(part.name)) {
      for (const memoryId of extractSearchMemoryIds(part.output)) {
        if (!roleById.has(memoryId)) {
          roleById.set(memoryId, "referenced");
        }
      }
      continue;
    }
    if (part.name === "remember") {
      const memoryId = extractRememberMemoryId(part.output);
      if (memoryId !== null) {
        roleById.set(memoryId, "saved");
      }
    }
  }

  return Array.from(roleById, ([memoryId, role]) => ({ memoryId, role }));
};
