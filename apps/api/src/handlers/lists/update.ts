import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { LEGAL_LIST_STATUSES, legalLists } from "@/api/db/schema";
import { legalListRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { lockLegalListForUpdate } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { pickDefined } from "@/api/lib/pick-defined";
import { includes } from "@/api/lib/type-guards";

const bodySchema = v.object({
  id: resourceIdSchema("legalList"),
  name: v.optional(displayNameSchema()),
  description: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(10_000)))),
  status: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(32))),
});

const config = {
  effect: "write",
  contract: "patch",
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "Rename a list, change its description, or move it between active and " +
    "archived. Only the fields you pass are written, an unrecognized status " +
    "is refused, and a call that changes nothing is a no-op rather than an " +
    "error.",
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

const parseLegalListStatus = (value: string | undefined) => {
  if (value === undefined || includes(LEGAL_LIST_STATUSES, value)) {
    return value;
  }
  return null;
};

const updateList = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, body, recordAuditEvent }) {
    const status = parseLegalListStatus(body.status);
    if (status === null) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid List status" }),
      );
    }

    const result = yield* Result.await(
      safeDb(async (tx) => {
        const target =
          and(
            eq(legalLists.id, body.id),
            eq(legalLists.workspaceId, workspaceId),
          ) ?? panic("A list update must identify its target");
        const existing = await lockLegalListForUpdate(tx, target);
        if (!existing) {
          return null;
        }

        const updates = pickDefined(
          { name: body.name, description: body.description, status },
          ["name", "description", "status"],
        );
        const changeEntries = new Map<string, { old: unknown; new: unknown }>();
        for (const field of ["name", "description", "status"] as const) {
          const next = updates[field];
          if (next !== undefined && next !== existing[field]) {
            changeEntries.set(field, { old: existing[field], new: next });
          }
        }
        const changes: Record<string, { old: unknown; new: unknown }> =
          Object.fromEntries(changeEntries);

        if (changeEntries.size === 0) {
          return { id: existing.id };
        }

        const [updated] = await tx
          .update(legalLists)
          .set({ ...updates, updatedAt: new Date() })
          .where(target)
          .returning({ id: legalLists.id });
        if (!updated) {
          return panic("A locked list disappeared during update");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST,
          resourceId: updated.id,
          changes,
        });

        return updated;
      }),
    );

    if (!result) {
      return Result.err(
        new HandlerError({ status: 404, message: "List not found" }),
      );
    }

    return Result.ok({ id: result.id });
  },
);

export default updateList;
