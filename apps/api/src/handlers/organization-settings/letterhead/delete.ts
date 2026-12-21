import { Result } from "better-result";
import { and, eq, isNotNull } from "drizzle-orm";
import * as v from "valibot";

import { organizationSettings } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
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
      type: "aggregate",
      aggregates: ["organizationSettings"],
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
        const acquisition = await withAggregateRowQuery({
          aggregate: "organizationSettings",
          id: organizationId,
          tx,
          mode: "update",
          select: (lockTx) =>
            lockTx
              .select({
                organizationId: organizationSettings.organizationId,
                letterheadRevision: organizationSettings.letterheadRevision,
                savedDesigns: organizationSettings.savedDesigns,
              })
              .from(organizationSettings),
        });
        const current = acquisition.rows.at(0);
        if (
          current?.letterheadRevision === body.revision &&
          current.savedDesigns.some(
            ({ options }) => options.stationery.type === "organization",
          )
        ) {
          return "in-use";
        }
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
          return "stale";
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
        return "cleared";
      }),
    );
    if (cleared === "in-use") {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "conflict",
          message: "A saved design still uses this letterhead.",
        }),
      );
    }
    if (cleared === "stale") {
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
