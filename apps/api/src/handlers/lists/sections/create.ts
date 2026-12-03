import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import { legalListSections } from "@/api/db/schema";
import { legalListRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";

const bodySchema = v.object({
  listId: resourceIdSchema("legalList"),
  name: displayNameSchema(),
  position: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "Add a section to an active list, with a name and an optional ordering " +
    "position. Refused when the list is not active or already holds its " +
    "maximum number of sections.",
  permissions: { view: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: legalListRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  body: bodySchema,
} satisfies WorkspaceHandlerConfig;

const createSection = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, body, recordAuditEvent }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const list = await tx.query.legalLists.findFirst({
          where: {
            id: { eq: body.listId },
            workspaceId: { eq: workspaceId },
            status: { eq: "active" },
          },
          columns: { id: true },
        });
        if (!list) {
          return { status: "missing" as const };
        }

        const count = await tx.$count(
          legalListSections,
          and(
            eq(legalListSections.workspaceId, workspaceId),
            eq(legalListSections.listId, body.listId),
          ),
        );
        if (count >= LIMITS.legalListSectionsPerList) {
          return { status: "limit" as const };
        }

        const id = createSafeId<"legalListSection">();
        await tx.insert(legalListSections).values({
          id,
          workspaceId,
          listId: body.listId,
          name: body.name,
          position:
            body.position ??
            `~${Temporal.Now.instant().epochMilliseconds}:${id}`,
        });
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST,
          resourceId: body.listId,
          metadata: { operation: "section_created", sectionId: id },
          changes: {
            section: { old: null, new: { id, name: body.name } },
          },
        });
        return { status: "created" as const, id };
      }),
    );

    if (result.status === "missing") {
      return Result.err(
        new HandlerError({ status: 404, message: "Active List not found" }),
      );
    }
    if (result.status === "limit") {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "List section limit reached",
        }),
      );
    }
    return Result.ok({ id: result.id });
  },
);

export default createSection;
