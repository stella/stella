import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { docxSuggestions } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { syncReviewFindingsForSuggestions } from "@/api/lib/document-review/suggestion-finding-sync";
import { lockSuggestionStates } from "@/api/lib/docx/suggestion-draft";
import {
  DOCX_PENDING_CAPACITY,
  docxSuggestionsPendingLimitError,
  lockDocxSuggestionPendingCapacity,
} from "@/api/lib/docx/suggestion-pending-capacity";
import {
  moveSuggestion,
  refuseDecision,
  SUGGESTION_REFUSAL,
} from "@/api/lib/docx/suggestion-state";
import type { SuggestionDecision } from "@/api/lib/docx/suggestion-state";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

/**
 * Revert a resolved suggestion back to pending, clearing the resolution
 * fields, or withdraw an acceptance no saved draft of the caller holds yet;
 * a saved one is withdrawn by the next save without it. `entity update`
 * permission. The row is locked before its state is read, so any other
 * pending row is refused with its reason and a revert can't silently
 * override a resolve that lands concurrently.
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
      "to the document file. A suggestion left as it is answers " +
      "{ updated: false } with the reason: not_found, already_open (pending " +
      "already), applied_by_other (someone else is applying it) or " +
      "held_in_draft (its change is saved in the caller's unfinished edit; " +
      "continue that edit to take it out). A document at its " +
      "pending-suggestion limit refuses the revert. A linked document-review finding is reopened with it.",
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
    const outcome = yield* Result.await(
      safeDb(async (tx): Promise<SuggestionDecision | "pending-limit"> => {
        const capacity = await lockDocxSuggestionPendingCapacity({
          tx,
          workspaceId,
          entityId: params.entityId,
        });
        if (capacity.type === DOCX_PENDING_CAPACITY.entityNotFound) {
          return refuseDecision(SUGGESTION_REFUSAL.notFound);
        }
        const row = (
          await lockSuggestionStates({
            tx,
            where: and(
              eq(docxSuggestions.id, params.suggestionId),
              eq(docxSuggestions.entityId, params.entityId),
              eq(docxSuggestions.workspaceId, workspaceId),
            ),
            limit: 1,
            now: new Date(),
          })
        ).at(0);
        if (row === undefined) {
          return refuseDecision(SUGGESTION_REFUSAL.notFound);
        }
        const move = moveSuggestion(row.state, {
          type: "revert",
          userId: user.id,
        });
        if (move.type === "refused") {
          return refuseDecision(move.reason);
        }
        const decided = row.state.type === "decided";
        // A row that was pending all along takes no capacity.
        if (decided && capacity.remaining === 0) {
          return "pending-limit";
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
          return { updated: true };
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
        return { updated: true };
      }),
    );

    return outcome === "pending-limit"
      ? Result.err(docxSuggestionsPendingLimitError())
      : Result.ok(outcome);
  },
);

export default revertDocxSuggestion;
