import { Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { documentCommentMentionWork } from "@/api/lib/entities/comments/document-mention-work";
import {
  documentCommentMentionsBody,
  recordDocumentCommentMentions,
} from "@/api/lib/entities/comments/document-mentions";
import { startOwedWork } from "@/api/lib/idempotency/owed-work";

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
    mcp: { type: "internal", reason: "session_token_exchange" },
  } satisfies WorkspaceHandlerConfig,
  async function* ({ body, safeDb, session, user, workspaceId }) {
    const { owedSourceId } = yield* Result.await(
      resultTx(
        safeDb,
        async (tx) =>
          await recordDocumentCommentMentions({
            ...body,
            organizationId: session.activeOrganizationId,
            tx,
            userId: user.id,
            workspaceId,
          }),
      ),
    );
    if (owedSourceId !== null) {
      startOwedWork(documentCommentMentionWork, { sourceId: owedSourceId });
    }
    return Result.ok({ kept: true });
  },
);

export default createDocumentCommentMentions;
