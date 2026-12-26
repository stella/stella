import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "show-more-label",
  capability: "The words that show the rest of a shortened list",
  owner: ["apps/web/src/components/capped-items.tsx"],
  summary:
    "A list beside or above other content shows its first rows through " +
    "CappedItems (@stll/ui/capped-items), which counts what is hidden, never " +
    "hides a single row and moves focus to the first new one. A diff's folded " +
    "lines take the same words from useShowMoreLabel.",
  enforcement: {
    kind: "literal-pattern",
    pattern: String.raw`(?:^|\.)showMoreCount$`,
    allowed: [],
  },
} as const satisfies OwnershipEntry;
