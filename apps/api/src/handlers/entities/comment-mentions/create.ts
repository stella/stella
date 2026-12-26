import { Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { documentCommentMentionWork } from "@/api/lib/entities/comments/document-mention-work";
import {
  documentCommentMentionsBody,
  recordDocumentCommentMentions,
} from "@/api/lib/entities/comments/document-mentions";
import { startOwedWork } from "@/api/lib/idempotency/owed-work";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

/**
 * Whom a comment written in an open document names. They are told once a
 * stored version holds the comment, never before.
 */
const createDocumentCommentMentions = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    body: documentCommentMentionsBody,
    permissions: { entity: ["update"], comment: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    aggregateMutation: { type: "aggregate", aggregates: ["workspace"] },
    contentDelivery: {
      type: "none",
      reason: "Keeps whom a comment names without returning stored files.",
    },
    mcp: { type: "internal", reason: "session_token_exchange" },
    realtime: noResourceSetUpdates(
      "Whom a comment names is kept with an unsaved draft nobody else reads; the saved version refreshes the document.",
    ),
  } satisfies WorkspaceHandlerConfig,
  async function* ({ body, safeDb, session, user, workspaceId }) {
    const { owedSourceId } = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        // Holds the matter while who can open it is read and kept.
        await withAggregateLock({
          aggregate: "workspace",
          id: { id: workspaceId, organizationId: session.activeOrganizationId },
          mode: "key share",
          tx,
        });
        return await recordDocumentCommentMentions({
          ...body,
          organizationId: session.activeOrganizationId,
          tx,
          userId: user.id,
          workspaceId,
        });
      }),
    );
    if (owedSourceId !== null) {
      startOwedWork(documentCommentMentionWork, { sourceId: owedSourceId });
    }
    return Result.ok({ kept: true });
  },
);

export default createDocumentCommentMentions;
