import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { docxSuggestions } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { syncReviewFindingsForSuggestions } from "@/api/lib/document-review/suggestion-finding-sync";
import {
  findOwnBrowserEditSession,
  lockSuggestionStates,
} from "@/api/lib/docx/suggestion-draft";
import { moveSuggestion } from "@/api/lib/docx/suggestion-state";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import { tResolveDocxSuggestionBody } from "./schemas";

/**
 * Resolve a pending suggestion to accepted or rejected, recording who
 * resolved it and when (the audit trail). `entity update` permission.
 *
 * The row is locked before its state is read, so two concurrent resolves
 * cannot both win and an already-resolved row is a no-op `{ updated: false }`
 * rather than a silent double-write.
 *
 * An acceptance made in an open browser edit session only links the row to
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
      "suggestion only once its change is in the document. While the caller " +
      "is editing the document in the browser, an acceptance stays pending " +
      "until that edit is finished with the change in it. A suggestion that " +
      "is no longer pending, that someone else is applying, or whose change is " +
      "saved in the caller's unfinished edit answers { updated: false } and is left as it is; " +
      "a linked document-review finding takes the same decision.",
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

    const updated = yield* Result.await(
      safeDb(async (tx) => {
        const now = new Date();
        const editSessionId =
          body.status === "accepted"
            ? await findOwnBrowserEditSession({
                tx,
                workspaceId,
                entityId: params.entityId,
                userId: user.id,
                editSessionId: body.editSessionId,
              })
            : undefined;
        if (
          body.status === "accepted" &&
          body.editSessionId !== undefined &&
          editSessionId === undefined
        ) {
          return false;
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
          return false;
        }
        const move = moveSuggestion(
          row.state,
          body.status === "accepted"
            ? { type: "accept", userId: user.id, sessionId: editSessionId }
            : { type: "reject", userId: user.id },
        );
        if (move.type === "refused" || move.type === "kept") {
          return move.type === "kept";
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
          return true;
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
        return true;
      }),
    );

    return Result.ok({ updated });
  },
);

export default resolveDocxSuggestion;
