import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "dotted-detail",
  capability: "Words with a dotted underline that open a small card",
  owner: [
    "packages/ui/src/components/dotted-detail.tsx",
    "packages/ui/src/components/dotted-detail.native.tsx",
  ],
  summary:
    "DottedDetail (@stll/ui/dotted-detail) opens its card on a resting " +
    "pointer, a tap, Enter or Space and closes it on Escape. On mobile a tap toggles the detail in place. A tooltip never " +
    "opens on a tap and a preview card is for links, so neither carries a " +
    "detail that a reader must be able to reach. It is a button, so it never " +
    "stands inside another control.",
  enforcement: {
    kind: "custom-rule",
    rule: "dotted-detail-owner/dotted-detail-owner",
    reason:
      "The rule also reads arbitrary classes, inline styles and CSS strings, " +
      "and keeps the marks on a document's text apart.",
  },
} as const satisfies OwnershipEntry;
