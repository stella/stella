import { Result } from "better-result";
import { and, eq, isNotNull } from "drizzle-orm";
import * as v from "valibot";

import { organizationSettings } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";

import { letterheadUpdates, revisionSchema } from "./common";

export default createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Remove the default letterhead from future documents. Existing documents stay unchanged. Pass revision from organization-settings.letterhead.get. On version_conflict reload and check the current setting.",
    permissions: { organizationSettings: ["update"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    aggregateMutation: {
      type: "independent",
      reason:
        "One conditional update clears only the active organization's matching letterhead revision and records its audit event in the same transaction.",
    },
    realtime: letterheadUpdates,
    mcp: {
      type: "capability",
      reason: "organization_admin",
      consumesServices: false,
    },
    body: v.strictObject({ revision: revisionSchema }),
  },
  async function* ({ body, safeDb, session, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const cleared = yield* Result.await(
      safeDb(async (tx) => {
        const [row] = await tx
          .update(organizationSettings)
          .set({
            letterheadDocx: null,
            letterheadRevision: Bun.randomUUIDv7(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(organizationSettings.organizationId, organizationId),
              eq(organizationSettings.letterheadRevision, body.revision),
              isNotNull(organizationSettings.letterheadDocx),
            ),
          )
          .returning({ organizationId: organizationSettings.organizationId });
        if (!row) {
          return false;
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: row.organizationId,
          metadata: {
            field: "letterhead",
            change: "cleared",
            revision: body.revision,
          },
        });
        return true;
      }),
    );
    if (!cleared) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: VERSION_CONFLICT_ERROR_CODE,
          message:
            "The letterhead changed or was already removed. Reload the current setting.",
        }),
      );
    }
    return Result.ok({ configured: false });
  },
);
