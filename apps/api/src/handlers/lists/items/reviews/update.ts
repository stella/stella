import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { LEGAL_LIST_ITEM_OPERATION } from "@stll/api-contract/audit-log";

import {
  LEGAL_LIST_REVIEW_DECISIONS,
  legalListItemReviews,
  legalListItems,
} from "@/api/db/schema";
import { legalListRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { includes } from "@/api/lib/type-guards";

const bodySchema = v.object({
  listId: resourceIdSchema("legalList"),
  itemEntityId: resourceIdSchema("entity"),
  decision: v.pipe(v.string(), v.minLength(1), v.maxLength(32)),
  note: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(10_000)))),
});
const config = {
  effect: "write",
  contract: "patch",
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "Record a review decision on one list item, with an optional note. The " +
    "item's review status becomes that decision and the decision is appended " +
    "to the item's review history; an unrecognized decision is refused.",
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

const reviewItem = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, user, body, recordAuditEvent }) {
    if (!includes(LEGAL_LIST_REVIEW_DECISIONS, body.decision)) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid review decision" }),
      );
    }
    const decision = body.decision;
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const updated = await tx
          .update(legalListItems)
          .set({ reviewStatus: decision, updatedAt: new Date() })
          .where(
            and(
              eq(legalListItems.entityId, body.itemEntityId),
              eq(legalListItems.listId, body.listId),
              eq(legalListItems.workspaceId, workspaceId),
            ),
          )
          .returning({ entityId: legalListItems.entityId });
        if (!updated.at(0)) {
          return null;
        }
        const reviewId = createSafeId<"legalListItemReview">();
        await tx.insert(legalListItemReviews).values({
          id: reviewId,
          workspaceId,
          listId: body.listId,
          itemEntityId: body.itemEntityId,
          decision,
          note: body.note ?? null,
          reviewerId: user.id,
        });
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
          resourceId: body.itemEntityId,
          metadata: {
            operation: LEGAL_LIST_ITEM_OPERATION.reviewRecorded,
            reviewId,
            decision,
          },
        });
        return reviewId;
      }),
    );
    if (!result) {
      return Result.err(
        new HandlerError({ status: 404, message: "List item not found" }),
      );
    }
    return Result.ok({ id: result });
  },
);

export default reviewItem;
