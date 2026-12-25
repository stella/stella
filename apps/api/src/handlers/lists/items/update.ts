import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { LEGAL_LIST_ITEM_OPERATION } from "@stll/api-contract/audit-log";

import { legalListItems } from "@/api/db/schema";
import { legalListRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { pickDefined } from "@/api/lib/pick-defined";

const bodySchema = v.object({
  listId: resourceIdSchema("legalList"),
  itemEntityId: resourceIdSchema("entity"),
  sectionId: v.optional(v.nullable(resourceIdSchema("legalListSection"))),
  position: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
  description: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(10_000)))),
});
const config = {
  effect: "write",
  contract: "patch",
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "Change one list item's section, its ordering position within the list, " +
    "or its description; only the fields you pass are written, and a section " +
    "that does not belong to this list is refused. The item's name, status, " +
    "priority, and due date live on the task behind it, so change those with " +
    "tasks.update.",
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

const updateItem = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, body, recordAuditEvent }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        if (body.sectionId) {
          const section = await tx.query.legalListSections.findFirst({
            where: {
              id: { eq: body.sectionId },
              listId: { eq: body.listId },
              workspaceId: { eq: workspaceId },
            },
            columns: { id: true },
          });
          if (!section) {
            return false;
          }
        }
        const updates = pickDefined(body, [
          "sectionId",
          "position",
          "description",
        ]);
        const row = await tx
          .update(legalListItems)
          .set({ ...updates, updatedAt: new Date() })
          .where(
            and(
              eq(legalListItems.entityId, body.itemEntityId),
              eq(legalListItems.listId, body.listId),
              eq(legalListItems.workspaceId, workspaceId),
            ),
          )
          .returning({ id: legalListItems.entityId });
        if (!row.at(0)) {
          return false;
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
          resourceId: body.itemEntityId,
          metadata: { operation: LEGAL_LIST_ITEM_OPERATION.itemUpdated },
        });
        return true;
      }),
    );
    if (!result) {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "List item or section not found",
        }),
      );
    }
    return Result.ok({ id: body.itemEntityId });
  },
);

export default updateItem;
