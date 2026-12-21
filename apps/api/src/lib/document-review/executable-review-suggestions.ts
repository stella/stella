import { and, eq, inArray } from "drizzle-orm";

import { documentReviewFindings } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { executableReviewFix } from "@/api/lib/document-review/review-fix-target";

type ReviewSuggestionScope = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  findingIds: SafeId<"documentReviewFinding">[];
};

/** A staged operation predates any later tightening of the grounding rules.
 * Recheck the linked evidence on hydration and before recording acceptance. */
export const executableReviewFindingIds = async ({
  tx,
  workspaceId,
  entityId,
  findingIds,
}: ReviewSuggestionScope) => {
  const valid = new Set<SafeId<"documentReviewFinding">>();
  if (findingIds.length === 0) {
    return valid;
  }
  const rows = await tx
    .select({
      id: documentReviewFindings.id,
      payload: documentReviewFindings.payload,
    })
    .from(documentReviewFindings)
    .where(
      and(
        eq(documentReviewFindings.workspaceId, workspaceId),
        eq(documentReviewFindings.entityId, entityId),
        inArray(documentReviewFindings.id, findingIds),
      ),
    )
    .limit(findingIds.length);
  for (const row of rows) {
    if (executableReviewFix(row.payload.finding) !== null) {
      valid.add(row.id);
    }
  }
  return valid;
};
