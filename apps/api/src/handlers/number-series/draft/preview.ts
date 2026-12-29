import { panic, Result } from "better-result";

import { previewNumberSeriesDraftQuery } from "@/api/handlers/number-series/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  readLastSequence,
  readNextNumber,
  readSkippedNumbers,
} from "@/api/lib/billing/next-number";
import {
  MAX_NUMBER_SERIES_SEQUENCE_DIGITS,
  validateNumberPattern,
} from "@/api/lib/billing/number-pattern";
import { readIssueDay } from "@/api/lib/billing/number-series";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Preview what a number series would give next in the current period before it is created or changed. Pass numberSeriesId for a saved series and nextSequence for the number to count on from. skipped names the first and last number a higher start leaves unused.",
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
  query: previewNumberSeriesDraftQuery,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ query, safeDb, session }) {
    const { documentType, pattern, padding } = query;
    const valid = validateNumberPattern({
      pattern,
      padding,
      sequenceDigitsBudget: MAX_NUMBER_SERIES_SEQUENCE_DIGITS,
    });
    if (Result.isError(valid)) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "validation_error",
          message: valid.error.message,
          issues: [{ path: "pattern", message: valid.error.message }],
        }),
      );
    }
    const preview = yield* Result.await(
      safeDb(async (tx) => {
        const organizationId = session.activeOrganizationId;
        const issuedAt = await readIssueDay(tx, organizationId);
        const draft = {
          organizationId,
          documentType,
          pattern,
          padding,
          sellerProfileId: query.sellerProfileId ?? null,
        };
        const saved =
          query.numberSeriesId === undefined
            ? null
            : await tx.query.numberSeries.findFirst({
                columns: {
                  id: true,
                  organizationId: true,
                  documentType: true,
                  pattern: true,
                  padding: true,
                },
                where: {
                  id: { eq: query.numberSeriesId },
                  organizationId: { eq: organizationId },
                  archivedAt: { isNull: true },
                },
              });
        if (saved === undefined) {
          return { status: "not_found" } as const;
        }
        // The count is kept under a changed template, so it is read by the saved one.
        const lastValue =
          saved === null
            ? 0
            : await readLastSequence(tx, { series: saved, issuedAt });
        const series = { ...draft, id: saved?.id ?? null };
        const nextSequence = query.nextSequence ?? lastValue + 1;
        const next = await readNextNumber(tx, {
          series,
          issuedAt,
          lastValue: nextSequence - 1,
        });
        return next.isErr()
          ? ({ status: "refused", error: next.error } as const)
          : ({
              status: "preview",
              next: next.value,
              skipped: await readSkippedNumbers(tx, {
                series,
                issuedAt,
                lastValue,
                nextSequence,
              }),
            } as const);
      }),
    );
    switch (preview.status) {
      case "not_found":
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Number series not found",
            hint: "Read the active series with number-series.list.",
          }),
        );
      case "refused":
        return Result.err(preview.error);
      case "preview":
        return Result.ok({
          number: preview.next.number,
          availability: preview.next.availability,
          variesBySeller: preview.next.variesBySeller,
          skipped: preview.skipped,
        });
      default:
        preview satisfies never;
        return panic("Unhandled number series preview status");
    }
  },
);
