import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { docxSuggestions } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { syncReviewFindingsForSuggestions } from "@/api/lib/document-review/suggestion-finding-sync";
import { lockSuggestionStates } from "@/api/lib/docx/suggestion-draft";
import { moveSuggestion } from "@/api/lib/docx/suggestion-state";

import { tRejectPendingDocxSuggestionsBody } from "./schemas";

/**
 * Reject a set of pending suggestions in one write, recording who rejected
 * them and when. `entity update` permission.
 *
 * Same precondition as the single resolve: an id that is already resolved,
 * belongs to another entity, is being applied by someone else, is saved in an
 * unfinished edit, or is invisible to this workspace is skipped rather than
 * overwritten. The returned ids are the rows this call actually rejected.
 */
const rejectPendingDocxSuggestions = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    permissions: { entity: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "document_processing" },
    params: workspaceParams({ entityId: resourceIdSchema("entity") }),
    body: tRejectPendingDocxSuggestionsBody,
  },
  async function* ({
    workspaceId,
    params,
    body,
    recordAuditEvent,
    user,
    safeDb,
  }) {
    const rejected = yield* Result.await(
      safeDb(async (tx) => {
        const now = new Date();
        const locked = await lockSuggestionStates({
          tx,
          where: and(
            inArray(docxSuggestions.id, body.suggestionIds),
            eq(docxSuggestions.entityId, params.entityId),
            eq(docxSuggestions.workspaceId, workspaceId),
            eq(docxSuggestions.status, "pending"),
          ),
          limit: body.suggestionIds.length,
          now,
        });
        const rows = locked.filter(
          ({ state }) =>
            moveSuggestion(state, { type: "reject", userId: user.id }).type ===
            "decided",
        );
        if (rows.length === 0) {
          return [];
        }
        // audit: skip — the audit trail is each row itself: this write records
        // resolvedByUserId + resolvedAt, matching the single resolve. Linked
        // review findings are audited by the sync below.
        await tx
          .update(docxSuggestions)
          .set({
            status: "rejected",
            appliedMode: null,
            resolvedByUserId: user.id,
            resolvedAt: now,
            editSessionId: null,
            draftHeldAt: null,
          })
          .where(
            inArray(
              docxSuggestions.id,
              rows.map(({ id }) => id),
            ),
          );

        await syncReviewFindingsForSuggestions({
          tx,
          workspaceId,
          findingIds: rows.flatMap((row) =>
            row.originReviewFindingId === null
              ? []
              : [row.originReviewFindingId],
          ),
          status: "rejected",
          userId: user.id,
          recordAuditEvent,
        });
        return rows;
      }),
    );

    return Result.ok({ rejectedIds: rejected.map((row) => row.id) });
  },
);

export default rejectPendingDocxSuggestions;
