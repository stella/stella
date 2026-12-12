import { Result } from "better-result";
import * as v from "valibot";

import { API_CALENDAR_DATE_CHECK } from "@stll/api-contract/api-date";
import { BILLING_CODE_MAX_LENGTH } from "@stll/api-contract/billing";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resolveRatesInTransaction } from "@/api/lib/billing/rates";
import { rateResolutionMoneyResponse } from "@/api/lib/billing/response-schemas";
import { userIdSchema, withDescription } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { validateOrgUserId } from "@/api/lib/validated-org-user-id";

const resolveRateQuerySchema = v.object({
  activityCode: v.optional(
    v.pipe(v.string(), v.maxLength(BILLING_CODE_MAX_LENGTH)),
  ),
  userId: withDescription(userIdSchema, "User ID to resolve the rate for"),
  date: v.pipe(
    v.string(),
    v.isoDate(),
    API_CALENDAR_DATE_CHECK,
    v.description("Date to resolve the rate on (ISO YYYY-MM-DD)"),
  ),
});

const resolveRateHandler = createSafeHandler(
  {
    effect: "unverified",
    moneyResponse: rateResolutionMoneyResponse,
    contract: "patch",
    description:
      "Resolve the effective hourly rate for a user on a given date in a " +
      "matter. Default tables are tried in order: the matter's, then its " +
      "client's, then the firm's; the first with an applicable line prices it. " +
      "Within a table: user plus activity, role plus activity, " +
      "activity, user, role, then table default. Effective dates apply throughout. Returns the hourly rate in integer " +
      "minor currency units (e.g. cents), the currency, and source (matter, " +
      "client or organization: whose table priced it), or nulls when no " +
      "rate applies.",
    permissions: BILLING_MATTER_READ_PERMISSION,
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    mcp: { type: "tool", name: "resolve_rate" },
    access: "read",
    query: resolveRateQuerySchema,
  },
  async function* ({ safeDb, workspaceId, session, query }) {
    const userId = query.userId;
    const resolution = yield* Result.await(
      safeDb(async (tx) => {
        const validatedUserId = await validateOrgUserId(
          tx,
          brandPersistedUserId(userId),
          session.activeOrganizationId,
        );
        if (!validatedUserId) {
          return { status: "not-found" as const };
        }
        const rates = await resolveRatesInTransaction({
          tx,
          workspaceId,
          lookups: [
            {
              dateWorked: query.date,
              userId: validatedUserId,
              activityCode: query.activityCode,
            },
          ],
        });
        return {
          status: "ok" as const,
          rate: rates.values().next().value ?? null,
        };
      }),
    );

    if (resolution.status === "not-found") {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "User is not a member of this organization",
        }),
      );
    }

    return Result.ok(
      resolution.rate ?? { hourlyRate: null, currency: null, source: null },
    );
  },
);

export default resolveRateHandler;
