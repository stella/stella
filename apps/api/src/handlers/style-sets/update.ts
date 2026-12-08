import { Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { styleSets } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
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
        const [existing] = await tx
          .select({ name: styleSets.name })
          .from(styleSets)
          .where(
            and(
              eq(styleSets.id, params.styleSetId),
              eq(styleSets.organizationId, session.activeOrganizationId),
              isNull(styleSets.deletedAt),
            ),
          )
          .limit(1);
        if (!existing) {
          return null;
        }

        const [updated] = await tx
          .update(styleSets)
          .set({
            name,
            fileName: styleSetExportFileName(name),
            updatedAt: new Date(),
            updatedBy: user.id,
          })
          .where(
            and(
              eq(styleSets.id, params.styleSetId),
              eq(styleSets.organizationId, session.activeOrganizationId),
              isNull(styleSets.deletedAt),
            ),
          )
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
