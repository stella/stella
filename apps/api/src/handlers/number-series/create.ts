import { panic, Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";

import { numberSeries } from "@/api/db/schema";
import { createNumberSeriesBody } from "@/api/handlers/number-series/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  readNextNumber,
  writeNextSequence,
} from "@/api/lib/billing/next-number";
import {
  MAX_NUMBER_SERIES_SEQUENCE_DIGITS,
  validateNumberPattern,
} from "@/api/lib/billing/number-pattern";
import { readIssueDay } from "@/api/lib/billing/number-series";
import { lockNumberSeriesSettings } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationPermissionReplay } from "@/api/lib/idempotency/organization-replay-authorization";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Create a document number series in the active organization. nextSequence makes the current period start from a later number, such as when numbering moves over from another program.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  body: createNumberSeriesBody,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ body, safeDb, session, recordAuditEvent }) {
    const valid = validateNumberPattern({
      pattern: body.pattern,
      padding: body.padding,
      sequenceDigitsBudget: MAX_NUMBER_SERIES_SEQUENCE_DIGITS,
    });
    if (Result.isError(valid)) {
      return Result.err(
        new HandlerError({ status: 400, message: valid.error.message }),
      );
    }
    const created = yield* Result.await(
      safeDb(async (tx) => {
        await lockNumberSeriesSettings(tx, {
          organizationId: session.activeOrganizationId,
          documentType: body.documentType,
        });
        if (body.sellerProfileId) {
          const profile = await tx.query.sellerProfiles.findFirst({
            columns: { id: true },
            where: {
              id: { eq: body.sellerProfileId },
              organizationId: { eq: session.activeOrganizationId },
              archivedAt: { isNull: true },
            },
          });
          if (!profile) {
            return { status: "profile_not_found" } as const;
          }
        }
        const { nextSequence } = body;
        const issuedAt = await readIssueDay(tx, session.activeOrganizationId);
        if (nextSequence !== undefined) {
          const next = await readNextNumber(tx, {
            series: {
              id: null,
              organizationId: session.activeOrganizationId,
              documentType: body.documentType,
              pattern: body.pattern,
              padding: body.padding,
              sellerProfileId: body.sellerProfileId ?? null,
            },
            issuedAt,
            lastValue: nextSequence - 1,
          });
          if (next.isErr()) {
            return { status: "refused", error: next.error } as const;
          }
        }
        const existing = await tx
          .select({ id: numberSeries.id })
          .from(numberSeries)
          .where(
            and(
              eq(numberSeries.organizationId, session.activeOrganizationId),
              eq(numberSeries.documentType, body.documentType),
              body.sellerProfileId
                ? eq(numberSeries.sellerProfileId, body.sellerProfileId)
                : isNull(numberSeries.sellerProfileId),
              eq(numberSeries.isDefault, true),
              isNull(numberSeries.archivedAt),
            ),
          )
          .limit(1);
        const rows = await tx
          .insert(numberSeries)
          .values({
            organizationId: session.activeOrganizationId,
            documentType: body.documentType,
            name: body.name,
            pattern: body.pattern,
            padding: body.padding,
            sellerProfileId: body.sellerProfileId ?? null,
            isDefault: existing.length === 0,
          })
          .returning();
        const series = rows.at(0) ?? panic("Failed to create number series");
        if (nextSequence !== undefined) {
          await writeNextSequence(tx, { series, issuedAt, nextSequence });
        }
        const row = { id: series.id, isDefault: series.isDefault };
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.NUMBER_SERIES,
          resourceId: row.id,
          workspaceId: null,
          metadata: {
            documentType: body.documentType,
            isDefault: row.isDefault,
          },
          ...(nextSequence === undefined
            ? {}
            : { changes: { nextSequence: { old: null, new: nextSequence } } }),
        });
        return { status: "created", row } as const;
      }),
    );
    if (created.status === "profile_not_found") {
      return Result.err(
        new HandlerError({ status: 404, message: "Seller profile not found" }),
      );
    }
    if (created.status === "refused") {
      return Result.err(created.error);
    }
    return Result.ok(created.row);
  },
  {
    authorize: async (context) =>
      await authorizeOrganizationPermissionReplay(context, config.permissions),
  },
);
