import type { ReviewFinding } from "@/api/lib/document-review/review-finding-types";

/** Older reviews replaced the first of several cited blocks with the entire
 * proposal. A phrase replacement instead carries its own exact search text. */
export const executableReviewFix = ({
  fix,
  citations,
}: Pick<ReviewFinding, "fix" | "citations">) => {
  if (fix?.kind !== "replaceBlock") {
    return fix;
  }
  return citations.length > 0 &&
    citations.every(({ blockId }) => blockId === fix.blockId)
    ? fix
    : null;
};
