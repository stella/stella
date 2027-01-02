import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "statute-text-gap-marks",
  capability: "Marking a place where a statute's text is missing",
  owner: ["packages/legal-ast/src/text-gap.ts"],
  summary:
    "Builds the mark a stored text carries where words are missing, and reads it back. A publisher's reader that marks such places imports `textGapInline` or `inlinesOfTextWithGaps`; it is listed here once every answer about its country's statutes says what a marked text can and cannot tell.",
  enforcement: {
    kind: "import",
    specifiers: ["@stll/legal-ast/text-gap"],
    names: ["textGapInline", "inlinesOfTextWithGaps"],
    allowed: [
      {
        path: "apps/web/src/features/statutes/statute-reader-blocks.ts",
        reason: "Draws the marks of an act again in its opening lines.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
