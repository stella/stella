import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { docxSuggestions } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { syncReviewFindingsForSuggestions } from "@/api/lib/document-review/suggestion-finding-sync";
import {
  lockSuggestionStates,
  readOwnDraftText,
} from "@/api/lib/docx/suggestion-draft";
import {
  moveSuggestion,
  SUGGESTION_REFUSAL,
} from "@/api/lib/docx/suggestion-state";

import { tRejectPendingDocxSuggestionsBody } from "./schemas";

/**
 * Reject a set of pending suggestions in one write, recording who rejected
 * them and when. `entity update` permission.
 *
 * Same precondition as the single resolve: an id that is already resolved,
 * belongs to another entity, is being applied by someone else, is saved in an
 * unfinished edit, or is invisible to this workspace is skipped rather than
 * overwritten. `rejectedIds` are the rows this call rejected; `refused` names
 * every other one with its reason. `ownDraftText` answers once for all of them.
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
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const now = new Date();
        const locked = await lockSuggestionStates({
          tx,
          where: and(
            inArray(docxSuggestions.id, body.suggestionIds),
            eq(docxSuggestions.entityId, params.entityId),
            eq(docxSuggestions.workspaceId, workspaceId),
          ),
          limit: body.suggestionIds.length,
          now,
        });
        const found = new Map(
          locked.map((row) => [
            row.id,
            {
              row,
              move: moveSuggestion(row.state, {
                type: "reject",
                userId: user.id,
              }),
            },
          ]),
        );
        const refused = body.suggestionIds.flatMap((id) => {
          const move = found.get(id)?.move;
          if (move === undefined) {
            return [{ id, reason: SUGGESTION_REFUSAL.notFound }];
          }
          return move.type === "refused" ? [{ id, reason: move.reason }] : [];
        });
        const rows = [...found.values()].flatMap(({ row, move }) =>
          move.type === "decided" ? [row] : [],
        );
        if (rows.length === 0) {
          return { rows, refused };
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
        return { rows, refused };
      }),
    );

    const rejectedIds = outcome.rows.map((row) => row.id);
    return Result.ok({
      rejectedIds,
      refused: outcome.refused,
      ownDraftText: await readOwnDraftText({
        safeDb,
        workspaceId,
        entityId: params.entityId,
        userId: user.id,
        rejectedIds,
      }),
    });
  },
);

export default rejectPendingDocxSuggestions;
