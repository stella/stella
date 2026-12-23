import { Result } from "better-result";
import { and, eq, isNotNull, ne, or } from "drizzle-orm";

import { docxSuggestions } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { lockDocxSuggestions } from "@/api/lib/db/aggregate-lock";
import { syncReviewFindingsForSuggestions } from "@/api/lib/document-review/suggestion-finding-sync";
import { notAppliedByOthers } from "@/api/lib/docx/suggestion-draft";
import {
  DOCX_PENDING_CAPACITY,
  docxSuggestionsPendingLimitError,
  lockDocxSuggestionPendingCapacity,
} from "@/api/lib/docx/suggestion-pending-capacity";
import { unreachable } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const REVERT_OUTCOME = {
  reverted: "reverted",
  unchanged: "unchanged",
  pendingLimit: "pending-limit",
} as const;

/**
 * Revert a resolved suggestion back to pending, clearing the resolution
 * fields, or take one back out of the caller's own unfinished draft.
 * `entity update` permission. The row is locked by the very condition that
 * makes it revertible, so any other pending row is a no-op
 * `{ updated: false }` and a revert can't silently override a resolve that
 * lands concurrently.
 *
 * A revert adds a pending row, so it holds the document's pending cap like a
 * create: at the cap, reverting a resolved row is refused with the same 409.
 *
 * A suggestion staged by a document review takes its finding back with it: the
 * decision and the application are both withdrawn, leaving the finding as the
 * engine produced it.
 */
const revertDocxSuggestion = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    idempotency: { type: "replay" },
    description:
      "Return an accepted or rejected redline suggestion to pending, clearing " +
      "who resolved it and when. This does not undo a change already applied " +
      "to the document file. A suggestion that is already pending answers " +
      "{ updated: false }; a document at its pending-suggestion limit refuses " +
      "the revert. A linked document-review finding is reopened with it.",
    permissions: { entity: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: {
      type: "capability",
      confirmation: "required",
      reason: "document_processing",
      consumesServices: false,
    },
    realtime: noResourceSetUpdates(
      "The document review store updates reverted suggestions locally and hydrates them when the document opens.",
    ),
    params: workspaceParams({
      entityId: resourceIdSchema("entity"),
      suggestionId: resourceIdSchema("docxSuggestion"),
    }),
  },
  async function* ({ workspaceId, params, recordAuditEvent, safeDb, user }) {
    // A decided row, or one the caller took back out of their own unfinished
    // draft.
    const revertible = and(
      eq(docxSuggestions.id, params.suggestionId),
      eq(docxSuggestions.entityId, params.entityId),
      eq(docxSuggestions.workspaceId, workspaceId),
      or(
        ne(docxSuggestions.status, "pending"),
        and(
          isNotNull(docxSuggestions.editSessionId),
          notAppliedByOthers(user.id, new Date()),
        ),
      ),
    );

    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const capacity = await lockDocxSuggestionPendingCapacity({
          tx,
          workspaceId,
          entityId: params.entityId,
        });
        if (capacity.type === DOCX_PENDING_CAPACITY.entityNotFound) {
          return REVERT_OUTCOME.unchanged;
        }
        const row = (await lockDocxSuggestions(tx, revertible, 1)).at(0);
        if (row === undefined) {
          return REVERT_OUTCOME.unchanged;
        }
        const decided = row.status !== "pending";
        // A row that was pending all along takes no capacity.
        if (decided && capacity.remaining === 0) {
          return REVERT_OUTCOME.pendingLimit;
        }

        // audit: skip — inverse of resolve; clears the row's own resolution
        // trail (resolvedByUserId / resolvedAt) back to pending. No separate
        // audit_log row, matching the create/resolve handlers. Reopening a
        // linked review finding is audited by the sync below, as taking the
        // decision was.
        await tx
          .update(docxSuggestions)
          .set({
            status: "pending",
            appliedMode: null,
            resolvedByUserId: null,
            resolvedAt: null,
            editSessionId: null,
            draftHeldAt: null,
          })
          .where(eq(docxSuggestions.id, row.id));
        if (!decided) {
          return REVERT_OUTCOME.reverted;
        }

        await syncReviewFindingsForSuggestions({
          tx,
          workspaceId,
          findingIds:
            row.originReviewFindingId === null
              ? []
              : [row.originReviewFindingId],
          status: "pending",
          userId: user.id,
          recordAuditEvent,
        });
        return REVERT_OUTCOME.reverted;
      }),
    );

    switch (outcome) {
      case REVERT_OUTCOME.reverted:
        return Result.ok({ updated: true });
      case REVERT_OUTCOME.unchanged:
        return Result.ok({ updated: false });
      case REVERT_OUTCOME.pendingLimit:
        return Result.err(docxSuggestionsPendingLimitError());
      default:
        return unreachable(`Unhandled revert outcome: ${String(outcome)}`);
    }
  },
);

export default revertDocxSuggestion;
