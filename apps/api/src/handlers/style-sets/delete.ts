import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { organizationSettings, styleSets } from "@/api/db/schema";
import { styleSetRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockStyleSetForEdit } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const paramsSchema = v.object({ styleSetId: resourceIdSchema("styleSet") });
const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete an organization style set and the stored package file " +
    "behind it. Documents and templates already created from the style set are " +
    "unaffected, because they copied its styles at creation time.",
  permissions: { styleSet: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: styleSetRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  params: paramsSchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, recordAuditEvent }) {
    yield* Result.await(
      resultTx(safeDb, async (tx) => {
        await lockStyleSetForEdit(tx, params.styleSetId);
        const existing = await tx.query.styleSets.findFirst({
          where: {
            id: { eq: params.styleSetId },
            organizationId: { eq: session.activeOrganizationId },
          },
          columns: {
            id: true,
            name: true,
            deletedAt: true,
          },
        });
        if (!existing) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "style_set_not_found",
              message: "Style set not found",
            }),
          );
        }

        if (existing.deletedAt) {
          return Result.ok();
        }

        // Saving a design takes the same style lock. Read its committed
        // references after acquiring that lock, before writing the tombstone.
        const [settings] = await tx
          .select({ designs: organizationSettings.savedDesigns })
          .from(organizationSettings)
          .where(
            eq(
              organizationSettings.organizationId,
              session.activeOrganizationId,
            ),
          )
          .limit(1);
        if (
          settings?.designs.some(
            ({ options }) => options.styleSetId === existing.id,
          )
        ) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: "conflict",
              message: "A saved design still uses this style set.",
            }),
          );
        }

        // The row is the durable cleanup request: it retains the exact current
        // and superseded package keys until the recurring cleanup confirms
        // storage erasure, or a live row assumes ownership of a reused key,
        // and removes the tombstone.
        // last-editor: none - a deletion tombstone that leaves every list
        await tx
          .update(styleSets)
          .set({ deletedAt: new Date() })
          .where(
            and(
              eq(styleSets.id, params.styleSetId),
              eq(styleSets.organizationId, session.activeOrganizationId),
            ),
          );
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.STYLE_SET,
          resourceId: existing.id,
          workspaceId: null,
          changes: {
            deleted: { old: { name: existing.name }, new: null },
          },
        });

        return Result.ok();
      }),
    );
    return Result.ok({});
  },
);
