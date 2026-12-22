import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { renderMatterReference } from "@stll/api-contract";
import { API_CALENDAR_DATE_CHECK } from "@stll/api-contract/api-date";
import { nextNumberSequence } from "@stll/api-contract/number-sequence";

import { numberSeriesAllocations, numberSeriesCounters } from "@/api/db/schema";
import { numberSeriesParams } from "@/api/handlers/number-series/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { toNumberPatternScopeKey } from "@/api/lib/billing/number-pattern";
import { numberSeriesExhausted } from "@/api/lib/billing/number-series";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Preview the next number for a date without reserving it. A concurrent issue can change the result.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "billing_admin",
    consumesServices: false,
  },
  access: "read",
  params: numberSeriesParams,
  query: v.object({
    issueDate: v.pipe(
      v.string(),
      v.isoDate(),
      API_CALENDAR_DATE_CHECK,
      v.minLength(10),
      v.maxLength(10),
    ),
  }),
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ params, query, safeDb, session }) {
    const issuedAt = new Date(`${query.issueDate}T00:00:00.000Z`);
    const preview = yield* Result.await(
      safeDb(async (tx) => {
        const series = await tx.query.numberSeries.findFirst({
          columns: {
            id: true,
            documentType: true,
            pattern: true,
            padding: true,
          },
          where: {
            id: { eq: params.numberSeriesId },
            organizationId: { eq: session.activeOrganizationId },
            archivedAt: { isNull: true },
          },
        });
        if (!series) {
          return { status: "not_found" } as const;
        }
        const periodKey = toNumberPatternScopeKey({
          pattern: series.pattern,
          now: issuedAt,
          timeZone: "UTC",
        });
        const counter = await tx
          .select({ lastValue: numberSeriesCounters.lastValue })
          .from(numberSeriesCounters)
          .where(
            and(
              eq(numberSeriesCounters.seriesId, series.id),
              eq(
                numberSeriesCounters.organizationId,
                session.activeOrganizationId,
              ),
              eq(numberSeriesCounters.periodKey, periodKey),
            ),
          )
          .limit(1);
        const seq = nextNumberSequence(counter.at(0)?.lastValue ?? 0);
        if (seq === null) {
          return { status: "exhausted" } as const;
        }
        const number = renderMatterReference({
          now: issuedAt,
          pattern: series.pattern,
          padding: series.padding,
          seq,
          timeZone: "UTC",
        });
        const existing = await tx
          .select({ number: numberSeriesAllocations.number })
          .from(numberSeriesAllocations)
          .where(
            and(
              eq(
                numberSeriesAllocations.organizationId,
                session.activeOrganizationId,
              ),
              eq(numberSeriesAllocations.documentType, series.documentType),
              eq(numberSeriesAllocations.number, number),
            ),
          )
          .limit(1);
        return {
          status: "preview" as const,
          value: {
            seriesId: series.id,
            number,
            availability:
              existing.length === 0 ? "available" : "already_allocated",
          },
        };
      }),
    );
    switch (preview.status) {
      case "not_found":
        return Result.err(
          new HandlerError({ status: 404, message: "Number series not found" }),
        );
      case "exhausted":
        return Result.err(numberSeriesExhausted());
      case "preview":
        return Result.ok(preview.value);
      default:
        preview satisfies never;
        return panic("Unhandled number series preview status");
    }
  },
);
