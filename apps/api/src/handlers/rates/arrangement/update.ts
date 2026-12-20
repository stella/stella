import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  BILLING_CAP_MINUTES_MAX,
  EMPTY_ARRANGEMENT_REVISION,
} from "@stll/api-contract/billing";
import { currencyCodeSchema } from "@stll/api-contract/currency-code";
import { withBillingRead } from "@stll/permissions";

import { billingArrangements } from "@/api/db/schema";
import { rateRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  billingArrangementResponse,
  readBillingUsage,
  recordBillingCapCrossings,
} from "@/api/lib/billing/arrangements";
import { exceedsBillingCaps } from "@/api/lib/billing/arrangements.logic";
import { updatedArrangementMoneyResponse } from "@/api/lib/billing/response-schemas";
import { minorUnitAmountSchema } from "@/api/lib/custom-schema";
import { lockBillingArrangement } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";

const expectedRevision = v.optional(
  v.pipe(v.number(), v.integer(), v.minValue(EMPTY_ARRANGEMENT_REVISION)),
);

const updateBillingArrangement = createSafeHandler(
  {
    effect: "write",
    moneyResponse: updatedArrangementMoneyResponse,
    contract: "replace",
    precondition: {
      type: "deferred",
      baselineId: "apps/api/src/handlers/rates/arrangement/update.ts",
    },
    description:
      "Set the matter's current billing arrangement in integer minor currency units. Hourly supports optional positive amount and minute caps with an alert threshold in basis points; flat fee supplies one amount. Refused for mixed-currency existing charged work or a cap below reserved invoice time. Pass the revision from rates.arrangement.get or 0 when arrangement is null to prevent replacing concurrent changes. Issued invoices retain their snapshots.",
    permissions: withBillingRead({ rate: ["update"] }),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: rateRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    body: v.union([
      v.strictObject({
        mode: v.literal("hourly"),
        currency: currencyCodeSchema,
        revision: expectedRevision,
      }),
      v.strictObject({
        mode: v.literal("hourly"),
        currency: currencyCodeSchema,
        revision: expectedRevision,
        capAmount: minorUnitAmountSchema(1),
        alertThresholdBps: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(10_000),
        ),
      }),
      v.strictObject({
        mode: v.literal("hourly"),
        currency: currencyCodeSchema,
        revision: expectedRevision,
        capAmount: v.optional(minorUnitAmountSchema(1)),
        capMinutes: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(BILLING_CAP_MINUTES_MAX),
        ),
        alertThresholdBps: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(10_000),
        ),
      }),
      v.strictObject({
        mode: v.literal("flat_fee"),
        currency: currencyCodeSchema,
        revision: expectedRevision,
        flatFeeAmount: minorUnitAmountSchema(0),
      }),
    ]),
  },
  async function* ({ body, safeDb, workspaceId, session, recordAuditEvent }) {
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const previous = await lockBillingArrangement(tx, workspaceId);
        const matter = await tx.query.workspaces.findFirst({
          where: {
            id: { eq: workspaceId },
            organizationId: { eq: session.activeOrganizationId },
          },
          columns: { id: true },
        });
        if (!matter) {
          return Result.err(
            new HandlerError({ status: 404, message: "Workspace not found" }),
          );
        }
        if (
          body.revision !== undefined &&
          body.revision !== (previous?.revision ?? EMPTY_ARRANGEMENT_REVISION)
        ) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: "billing_arrangement_stale",
              hint: "Call rates.arrangement.get, then retry rates.arrangement.update with its revision or 0 if arrangement is null.",
              message: "Billing arrangement changed; reload and try again",
            }),
          );
        }
        const usage = await readBillingUsage(tx, {
          workspaceId,
          currency: body.currency,
        });
        if (usage.currencyMismatch) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: "billing_currency_mismatch",
              hint: "Call rates.arrangement.summary.get and rates.arrangement.get; align the existing charged work currency before retrying rates.arrangement.update.",
              message: "Existing charged work uses a different currency",
            }),
          );
        }
        const capAmount =
          body.mode === "hourly" &&
          "capAmount" in body &&
          body.capAmount !== undefined
            ? cents(body.capAmount)
            : null;
        const capMinutes =
          body.mode === "hourly" && "capMinutes" in body
            ? body.capMinutes
            : null;
        if (
          exceedsBillingCaps({
            totalAmount: usage.billedAmount,
            totalMinutes: usage.billedMinutes,
            capAmount,
            capMinutes,
          })
        ) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: "billing_cap_below_reserved",
              hint: "Call rates.arrangement.summary.get, then retry rates.arrangement.update with amount and minute caps at least as large as summary.billedAmount and summary.billedMinutes respectively.",
              message: "Billing cap is below reserved invoice time",
            }),
          );
        }
        const values = {
          organizationId: session.activeOrganizationId,
          workspaceId,
          mode: body.mode,
          currency: body.currency,
          flatFeeAmount:
            body.mode === "flat_fee" ? cents(body.flatFeeAmount) : null,
          capAmount,
          capMinutes,
          alertThresholdBps:
            body.mode === "hourly" && "alertThresholdBps" in body
              ? body.alertThresholdBps
              : null,
          thresholdState: "below",
          capState: "below",
          minuteThresholdState: "below",
          minuteCapState: "below",
          currencyState: "matched",
          crossingSequence: previous?.crossingSequence ?? 0,
          revision: (previous?.revision ?? 0) + 1,
          updatedAt: new Date(),
        } as const;
        if (
          previous &&
          previous.mode === values.mode &&
          previous.currency === values.currency &&
          previous.flatFeeAmount === values.flatFeeAmount &&
          previous.capAmount === values.capAmount &&
          previous.capMinutes === values.capMinutes &&
          previous.alertThresholdBps === values.alertThresholdBps
        ) {
          return Result.ok(billingArrangementResponse(previous));
        }
        const rows = await tx
          .insert(billingArrangements)
          .values(values)
          .onConflictDoUpdate({
            target: billingArrangements.workspaceId,
            set: values,
          })
          .returning({
            mode: billingArrangements.mode,
            currency: billingArrangements.currency,
            flatFeeAmount: billingArrangements.flatFeeAmount,
            capAmount: billingArrangements.capAmount,
            capMinutes: billingArrangements.capMinutes,
            alertThresholdBps: billingArrangements.alertThresholdBps,
            revision: billingArrangements.revision,
          });
        const arrangement =
          rows.at(0) ?? panic("Arrangement upsert returned no row");
        await recordAuditEvent(tx, [
          {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
            resourceId: workspaceId,
            workspaceId,
            changes: {
              billingArrangement: {
                old: previous
                  ? {
                      mode: previous.mode,
                      currency: previous.currency,
                      flatFeeAmount: previous.flatFeeAmount,
                      capAmount: previous.capAmount,
                      capMinutes: previous.capMinutes,
                      alertThresholdBps: previous.alertThresholdBps,
                      revision: previous.revision,
                    }
                  : null,
                new: arrangement,
              },
            },
          },
        ]);
        await recordBillingCapCrossings(tx, { workspaceId, recordAuditEvent });
        return Result.ok(billingArrangementResponse(arrangement));
      }),
    );
    return outcome;
  },
);

export default updateBillingArrangement;
