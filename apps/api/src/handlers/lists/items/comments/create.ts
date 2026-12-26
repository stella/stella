import { Result } from "better-result";
import * as v from "valibot";

import { LEGAL_LIST_ITEM_OPERATION } from "@stll/api-contract/audit-log";

import { legalListItemComments } from "@/api/db/schema";
import { legalListRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { oweWork, startOwedWork } from "@/api/lib/idempotency/owed-work";
import { commentMentionWork } from "@/api/lib/lists/comment-mention-work";
import { resolveMentionTargets } from "@/api/lib/notifications/notifications";

const bodySchema = v.object({
  listId: resourceIdSchema("legalList"),
  itemEntityId: resourceIdSchema("entity"),
  body: v.pipe(v.string(), v.minLength(1), v.maxLength(10_000)),
});
const config = {
  effect: "write",
  contract: "patch",
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "Add a comment to one list item. The comment is stored against the item " +
    "and shows up in its activity trail.",
  permissions: { entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: legalListRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  body: bodySchema,
} satisfies WorkspaceHandlerConfig;

const createItemComment = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    user,
    body,
    recordAuditEvent,
    session,
  }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const item = await tx.query.legalListItems.findFirst({
          where: {
            entityId: { eq: body.itemEntityId },
            listId: { eq: body.listId },
            workspaceId: { eq: workspaceId },
          },
          columns: { entityId: true },
        });
        if (!item) {
          return null;
        }
        const id = createSafeId<"legalListItemComment">();
        await tx.insert(legalListItemComments).values({
          id,
          workspaceId,
          listId: body.listId,
          itemEntityId: body.itemEntityId,
          body: body.body,
          authorId: user.id,
        });
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
          resourceId: body.itemEntityId,
          metadata: {
            operation: LEGAL_LIST_ITEM_OPERATION.commentAdded,
            commentId: id,
          },
        });
        // Resolved inside the request's transaction and under the caller's
        // RLS scope, so a mention can only ever name somebody who is already
        // a member of this server-validated workspace.
        const mentions = await resolveMentionTargets(tx, {
          actorUserId: user.id,
          organizationId: session.activeOrganizationId,
          text: body.body,
          workspaceId,
        });
        // A mention names other people, and this handler's scope refuses a row
        // addressed to somebody else, so the comment owes the notifications.
        if (mentions.userIds.length > 0) {
          await oweWork(tx, {
            kind: "list_comment_mention",
            sourceId: id,
            organizationId: session.activeOrganizationId,
            payload: { commentId: id, workspaceId },
          });
        }
        return { id, mentions };
      }),
    );
    if (!result) {
      return Result.err(
        new HandlerError({ status: 404, message: "List item not found" }),
      );
    }

    if (result.mentions.userIds.length > 0) {
      startOwedWork(commentMentionWork, { sourceId: result.id });
    }

    return Result.ok({ id: result.id });
  },
);

export default createItemComment;
