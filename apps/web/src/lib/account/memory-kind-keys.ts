import type { TranslationKey } from "@/i18n/types";
import type { MemoryListItem } from "@/lib/memory-api";

export const MEMORY_KIND_KEYS = {
  preference: "memory.kinds.preference",
  instruction: "memory.kinds.instruction",
  fact: "common.fact",
  decision: "memory.kinds.decision",
  relationship: "memory.kinds.relationship",
} as const satisfies Record<MemoryListItem["kind"], TranslationKey>;
