import * as v from "valibot";

import { AI_MEMORY_KINDS } from "@/api/db/schema";
import type { AiMemoryScope } from "@/api/db/schema";
import { MEMORY_CHAT_READABLE_STATUSES } from "@/api/lib/memory/memory-read-scope";

import { chatRef, passthroughId, textWithRefs } from "./projection-schema";

/** Each stored scope by the name an agent sees: a workspace is a matter. */
export const MEMORY_SCOPE_NAMES = {
  organization: "organization",
  user: "user",
  workspace: "matter",
} as const satisfies Record<AiMemoryScope, string>;

/** remember. The chat's "saved" memory chip reads `memoryId`. */
export const REMEMBER_PROJECTION = v.strictObject({
  status: v.literal("saved"),
  memoryId: passthroughId(),
});

/**
 * search_memory. Source of truth: `handleSearchMemory` (`memory-tools.ts`).
 * The chat's memory chips read `results[].memoryId`.
 */
export const SEARCH_MEMORY_PROJECTION = v.strictObject({
  query: v.string(),
  results: v.array(
    v.strictObject({
      memoryId: passthroughId(),
      scope: v.picklist(Object.values(MEMORY_SCOPE_NAMES)),
      kind: v.picklist(AI_MEMORY_KINDS),
      status: v.picklist(MEMORY_CHAT_READABLE_STATUSES),
      pinned: v.boolean(),
      /** Named as every chat tool names a matter it found (`data-scope.ts`). */
      matterRef: v.nullable(chatRef("matter")),
      content: textWithRefs(),
      updatedAt: v.string(),
    }),
  ),
  nextCursor: v.nullable(passthroughId()),
});
