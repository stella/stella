import { panic, Result } from "better-result";
import { and, eq, isNull, ne } from "drizzle-orm";

import { numberSeries } from "@/api/db/schema";
import {
  numberSeriesParams,
  updateNumberSeriesBody,
} from "@/api/handlers/number-series/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  changeNextSequence,
  hasGivenNumbers,
} from "@/api/lib/billing/next-number";
import {
  MAX_NUMBER_SERIES_SEQUENCE_DIGITS,
  validateNumberPattern,
} from "@/api/lib/billing/number-pattern";
import { readIssueDay } from "@/api/lib/billing/number-series";
import { lockNumberSeriesSettings } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { pickDefined } from "@/api/lib/pick-defined";

const EDITABLE_FIELDS = [
  "name",
  "pattern",
  "padding",
  "sellerProfileId",
] as const;

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Update an active number series. Pattern and padding lock after first allocation. nextSequence sets the number the current period counts on from; preview it first with number-series.draft.preview.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  params: numberSeriesParams,
  body: updateNumberSeriesBody,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ body, params, safeDb, session, recordAuditEvent }) {
    const updates = pickDefined(body, EDITABLE_FIELDS);
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const target = await tx.query.numberSeries.findFirst({
          columns: { documentType: true },
          where: {
            id: { eq: params.numberSeriesId },
            organizationId: { eq: session.activeOrganizationId },
            archivedAt: { isNull: true },
          },
        });
        if (!target) {
          return { status: "not_found" } as const;
        }
        await lockNumberSeriesSettings(tx, {
          organizationId: session.activeOrganizationId,
          documentType: target.documentType,
        });
        const rows = await tx
          .select({
            id: numberSeries.id,
            pattern: numberSeries.pattern,
            padding: numberSeries.padding,
            sellerProfileId: numberSeries.sellerProfileId,
            isDefault: numberSeries.isDefault,
          })
          .from(numberSeries)
          .where(
            and(
              eq(numberSeries.id, params.numberSeriesId),
              eq(numberSeries.organizationId, session.activeOrganizationId),
              isNull(numberSeries.archivedAt),
            ),
          )
          .for("update");
        const current = rows.at(0);
        if (!current) {
          return { status: "not_found" } as const;
        }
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
        if (
          current.isDefault &&
          body.sellerProfileId !== undefined &&
          body.sellerProfileId !== current.sellerProfileId
        ) {
          const conflicting = await tx
            .select({ id: numberSeries.id })
            .from(numberSeries)
            .where(
              and(
                eq(numberSeries.organizationId, session.activeOrganizationId),
                eq(numberSeries.documentType, target.documentType),
                eq(numberSeries.isDefault, true),
                isNull(numberSeries.archivedAt),
                ne(numberSeries.id, current.id),
                body.sellerProfileId === null
                  ? isNull(numberSeries.sellerProfileId)
                  : eq(numberSeries.sellerProfileId, body.sellerProfileId),
              ),
            )
            .limit(1);
          if (conflicting.length > 0) {
            return { status: "scope_conflict" } as const;
          }
        }
        const pattern = body.pattern ?? current.pattern;
        const padding = body.padding ?? current.padding;
        const validation = validateNumberPattern({
          pattern,
          padding,
          sequenceDigitsBudget: MAX_NUMBER_SERIES_SEQUENCE_DIGITS,
        });
        if (Result.isError(validation)) {
          return {
            status: "invalid",
            message: validation.error.message,
          } as const;
        }
        const before = {
          ...current,
          organizationId: session.activeOrganizationId,
          documentType: target.documentType,
        };
        const templateChanged =
          pattern !== current.pattern || padding !== current.padding;
        if (templateChanged && (await hasGivenNumbers(tx, before))) {
          return { status: "allocated" } as const;
        }
        const sequence = await changeNextSequence(tx, {
          before,
          after: {
            ...before,
            pattern,
            padding,
            sellerProfileId:
              body.sellerProfileId === undefined
                ? current.sellerProfileId
                : body.sellerProfileId,
          },
          issuedAt: await readIssueDay(tx, session.activeOrganizationId),
          nextSequence: body.nextSequence,
        });
        if (sequence.isErr()) {
          return { status: "refused", error: sequence.error } as const;
        }
        const changedFields = [
          ...Object.keys(updates),
          ...(sequence.value === null ? [] : ["nextSequence"]),
        ];
        if (changedFields.length === 0) {
          return { status: "updated", id: current.id } as const;
        }
        const updated = await tx
          .update(numberSeries)
          .set({ ...updates, updatedAt: new Date() })
          .where(
            and(
              eq(numberSeries.id, current.id),
              eq(numberSeries.organizationId, session.activeOrganizationId),
            ),
          )
          .returning({ id: numberSeries.id });
        const row = updated.at(0);
        if (!row) {
          return { status: "not_found" } as const;
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.NUMBER_SERIES,
          resourceId: row.id,
          workspaceId: null,
          metadata: { changedFields },
          ...(sequence.value === null
            ? {}
            : { changes: { nextSequence: sequence.value } }),
        });
        return { status: "updated", id: row.id } as const;
      }),
    );
    switch (result.status) {
      case "updated":
        return Result.ok({ id: result.id });
      case "not_found":
        return Result.err(
          new HandlerError({ status: 404, message: "Number series not found" }),
        );
      case "profile_not_found":
        return Result.err(
          new HandlerError({
            status: 404,
            message: "Seller profile not found",
          }),
        );
      case "invalid":
        return Result.err(
          new HandlerError({ status: 400, message: result.message }),
        );
      case "scope_conflict":
        return Result.err(
          new HandlerError({
            status: 409,
            message:
              "A default number series already exists for this seller scope",
          }),
        );
      case "refused":
        return Result.err(result.error);
      case "allocated":
        return Result.err(
          new HandlerError({
            status: 409,
            message: "Pattern and padding cannot change after allocation",
          }),
        );
      default:
        result satisfies never;
        return panic("Unhandled number series update status");
    }
  },
);
