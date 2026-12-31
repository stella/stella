import { Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { styleSets } from "@/api/db/schema";
import { styleSetRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { lockStyleSetForEdit } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { libraryEdit } from "@/api/lib/library/last-editor";
import {
  normalizeStyleSetName,
  styleSetColumns,
  styleSetExportFileName,
} from "@/api/lib/style-sets";

const paramsSchema = v.object({ styleSetId: resourceIdSchema("styleSet") });
const bodySchema = v.object({ name: displayNameSchema() });

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Rename one organization style set; its export file name follows the new " +
    "name. The stored style package is untouched, so use style-sets.replace " +
    "or style-sets.from-editor.update to change the styles themselves.",
  permissions: { styleSet: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: styleSetRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  params: paramsSchema,
  body: bodySchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, body, recordAuditEvent }) {
    const name = yield* normalizeStyleSetName(body.name);
    const row = yield* Result.await(
      safeDb(async (tx) => {
        await lockStyleSetForEdit(tx, params.styleSetId);
        const active = and(
          eq(styleSets.id, params.styleSetId),
          eq(styleSets.organizationId, session.activeOrganizationId),
          isNull(styleSets.deletedAt),
        );
        const [existing] = await tx
          .select(styleSetColumns)
          .from(styleSets)
          .where(active)
          .limit(1);
        if (!existing) {
          return null;
        }
        if (existing.name === name) {
          return existing;
        }

        const { updatedAt, updatedBy } = libraryEdit(user.id);
        const [updated] = await tx
          .update(styleSets)
          .set({
            name,
            fileName: styleSetExportFileName(name),
            updatedAt,
            updatedBy,
          })
          .where(active)
          .returning(styleSetColumns);

        if (updated) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.STYLE_SET,
            resourceId: updated.id,
            workspaceId: null,
            changes: { name: { old: existing.name, new: updated.name } },
          });
        }

        return updated ?? null;
      }),
    );

    if (!row) {
      return Result.err(
        new HandlerError({ status: 404, message: "Style set not found" }),
      );
    }
    return Result.ok(row);
  },
);
