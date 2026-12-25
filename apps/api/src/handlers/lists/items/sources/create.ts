import { Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { LEGAL_LIST_ITEM_OPERATION } from "@stll/api-contract/audit-log";
import { LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH } from "@stll/api-contract/limits";
import { spotTargetSchema } from "@stll/api-contract/spot";

import {
  entities,
  entityVersions,
  legalListItemSources,
} from "@/api/db/schema";
import { legalListRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { writeFactSourceEdges } from "@/api/lib/lists/graph/fact-source-edges";
import { parseLegalListSourceLocator } from "@/api/lib/lists/source-locator";

const bodySchema = v.object({
  listId: resourceIdSchema("legalList"),
  itemEntityId: resourceIdSchema("entity"),
  sourceEntityId: resourceIdSchema("entity"),
  sourceEntityVersionId: resourceIdSchema("entityVersion"),
  locator: spotTargetSchema,
  quote: v.optional(
    v.nullable(
      v.pipe(v.string(), v.maxLength(LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH)),
    ),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "Attach a source to one list item: the document version it comes from " +
    "plus a locator (the whole document, a DOCX block, or a PDF page) and an " +
    "optional quote. The source must be a live document version in this " +
    "matter.",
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

const createItemSource = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, user, body, recordAuditEvent }) {
    const locator = parseLegalListSourceLocator(body.locator);
    if (!locator.success) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid source locator" }),
      );
    }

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
        const source = await tx
          .select({ id: entityVersions.id })
          .from(entityVersions)
          .innerJoin(
            entities,
            and(
              eq(entities.id, entityVersions.entityId),
              eq(entities.workspaceId, workspaceId),
              eq(entities.kind, "document"),
            ),
          )
          .where(
            and(
              eq(entityVersions.id, body.sourceEntityVersionId),
              eq(entityVersions.entityId, body.sourceEntityId),
              isNull(entityVersions.deletedAt),
            ),
          )
          .limit(1);
        if (!item || !source.at(0)) {
          return null;
        }

        const id = createSafeId<"legalListItemSource">();
        const sourceValues = {
          id,
          workspaceId,
          listId: body.listId,
          itemEntityId: body.itemEntityId,
          sourceEntityId: body.sourceEntityId,
          sourceEntityVersionId: body.sourceEntityVersionId,
          locator: locator.output,
          quote: body.quote ?? null,
          createdBy: user.id,
        } satisfies typeof legalListItemSources.$inferInsert;
        await tx.insert(legalListItemSources).values(sourceValues);
        await writeFactSourceEdges(tx, workspaceId, {
          type: "fact-sources",
          sourceIds: [id],
          producer: { type: "reviewer" },
        });
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
          resourceId: body.itemEntityId,
          metadata: {
            operation: LEGAL_LIST_ITEM_OPERATION.sourceAdded,
            sourceId: id,
          },
        });
        return id;
      }),
    );

    if (!result) {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "List item or source not found",
        }),
      );
    }
    return Result.ok({ id: result });
  },
);

export default createItemSource;
