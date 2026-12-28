import { panic, Result } from "better-result";
import * as v from "valibot";

import { API_CALENDAR_DATE_CHECK } from "@stll/api-contract/api-date";

import { numberSeriesParams } from "@/api/handlers/number-series/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  readLastSequence,
  readNextNumber,
} from "@/api/lib/billing/next-number";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Preview the next number for a date without reserving it: the one an invoice issued now would get, after numbers already used. variesBySeller says that a seller this series numbers already used it and gets a later one. A concurrent issue can change the result.",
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
            organizationId: true,
            documentType: true,
            pattern: true,
            padding: true,
            sellerProfileId: true,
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
        const next = await readNextNumber(tx, {
          series,
          issuedAt,
          lastValue: await readLastSequence(tx, { series, issuedAt }),
        });
        return next.isErr()
          ? ({ status: "refused", error: next.error } as const)
          : ({ status: "preview", next: next.value, id: series.id } as const);
      }),
    );
    switch (preview.status) {
      case "not_found":
        return Result.err(
          new HandlerError({ status: 404, message: "Number series not found" }),
        );
      case "refused":
        return Result.err(preview.error);
      case "preview":
        return Result.ok({
          seriesId: preview.id,
          number: preview.next.number,
          availability: preview.next.availability,
          variesBySeller: preview.next.variesBySeller,
        });
      default:
        preview satisfies never;
        return panic("Unhandled number series preview status");
    }
  },
);
