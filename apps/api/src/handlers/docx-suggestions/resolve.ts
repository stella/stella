import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { docxSuggestions } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { syncReviewFindingsForSuggestions } from "@/api/lib/document-review/suggestion-finding-sync";
import {
  holdOwnBrowserEditSession,
  lockSuggestionStates,
  readOwnDraftText,
} from "@/api/lib/docx/suggestion-draft";
import {
  moveSuggestion,
  refuseDecision,
  SUGGESTION_REFUSAL,
} from "@/api/lib/docx/suggestion-state";
import type {
  SuggestionDecision,
  SuggestionRejection,
} from "@/api/lib/docx/suggestion-state";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import { tResolveDocxSuggestionBody } from "./schemas";

/**
 * Resolve a pending suggestion to accepted or rejected, recording who
 * resolved it and when (the audit trail). `entity update` permission.
 *
 * The row is locked before its state is read, so two concurrent resolves
 * cannot both win and an already-resolved row is refused with its reason
 * rather than silently written twice.
 *
 * An acceptance that names its open browser edit session only links the row to
 * that session: it becomes `accepted` with the version that holds its text.
 * Once the session's stored draft holds the text, only a save without it
 * opens the suggestion to another decision.
 *
 * When the row came from a document review, the same write resolves the
 * finding behind it: accepting a redline here and accepting the finding in the
 * review list are one act, so they are one transaction.
 */
const resolveDocxSuggestion = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    idempotency: { type: "replay" },
    description:
      "Record a decision on one pending redline suggestion: accepted (with " +
      "the mode the change was applied in) or rejected. This records the " +
      "decision only and does not edit the document file, so accept a " +
      "suggestion only once its change is in the document. An acceptance " +
      "that names the caller's open edit session stays pending until that " +
      "edit is finished with the change in it. A suggestion left as " +
      "it is answers { updated: false } with the reason: not_found, decided " +
      "(no longer pending), applied_by_other (someone else is applying it), " +
      "held_in_draft (its change is saved in the caller's unfinished edit; " +
      "continue that edit to take it out) or session_ended. A rejection " +
      "also answers ownDraftText: possible when the caller's own unfinished " +
      "edit of the document may still contain the rejected clause, so check " +
      "it there; none; or unknown when it could not be read. A linked " +
      "document-review finding takes the same decision.",
    permissions: { entity: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: {
      type: "capability",
      confirmation: "required",
      reason: "document_processing",
      consumesServices: false,
    },
    realtime: noResourceSetUpdates(
      "The document review store updates resolved suggestions locally and hydrates them when the document opens.",
    ),
    params: workspaceParams({
      entityId: resourceIdSchema("entity"),
      suggestionId: resourceIdSchema("docxSuggestion"),
    }),
    body: tResolveDocxSuggestionBody,
  },
  async function* ({
    workspaceId,
    params,
    body,
    recordAuditEvent,
    user,
    safeDb,
  }) {
    // Apply-mode is carried only on an acceptance (required there by the
    // discriminated body); a rejection stores none.
    const appliedMode = body.status === "accepted" ? body.appliedMode : null;
    const editSessionId =
      body.status === "accepted" ? body.editSessionId : undefined;

    const decision = yield* Result.await(
      safeDb(async (tx): Promise<SuggestionDecision> => {
        const now = new Date();
        if (
          editSessionId !== undefined &&
          !(await holdOwnBrowserEditSession({
            tx,
            workspaceId,
            entityId: params.entityId,
            userId: user.id,
            editSessionId,
            now,
          }))
        ) {
          return refuseDecision(SUGGESTION_REFUSAL.sessionEnded);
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
            now,
          })
        ).at(0);
        if (row === undefined) {
          return refuseDecision(SUGGESTION_REFUSAL.notFound);
        }
        const move = moveSuggestion(
          row.state,
          body.status === "accepted"
            ? { type: "accept", userId: user.id, sessionId: editSessionId }
            : { type: "reject", userId: user.id },
        );
        if (move.type === "refused") {
          return refuseDecision(move.reason);
        }
        if (move.type === "kept") {
          return { updated: true };
        }

        // audit: skip — the audit trail is the row itself: this write records
        // resolvedByUserId + resolvedAt (who resolved it, when). A separate
        // audit_log row would duplicate that with no added accountability. The
        // linked review finding is different: a reviewer decision is audited
        // wherever it is taken, which the sync below does. A row applied in an
        // open edit session is only linked to it: nothing is decided until the
        // session is finished, which records the acceptance.
        await tx
          .update(docxSuggestions)
          .set(
            move.type === "decided"
              ? {
                  status: move.status,
                  appliedMode,
                  resolvedByUserId: user.id,
                  resolvedAt: now,
                  editSessionId: null,
                  draftHeldAt: null,
                }
              : { appliedMode, editSessionId, draftHeldAt: null },
          )
          .where(eq(docxSuggestions.id, row.id));
        if (move.type !== "decided") {
          return { updated: true };
        }

        await syncReviewFindingsForSuggestions({
          tx,
          workspaceId,
          findingIds:
            row.originReviewFindingId === null
              ? []
              : [row.originReviewFindingId],
          status: move.status,
          userId: user.id,
          recordAuditEvent,
        });
        return { updated: true };
      }),
    );

    const answer: SuggestionDecision | SuggestionRejection =
      decision.updated && body.status === "rejected"
        ? {
            updated: true,
            ownDraftText: await readOwnDraftText({
              safeDb,
              workspaceId,
              entityId: params.entityId,
              userId: user.id,
              rejectedIds: [params.suggestionId],
            }),
          }
        : decision;
    return Result.ok(answer);
  },
);

export default resolveDocxSuggestion;
