import { Result } from "better-result";
import * as v from "valibot";

import {
  identifyOrganizationJurisdictions,
  normalizePracticeJurisdictions,
  upsertPracticeJurisdictions,
} from "@/api/handlers/organization-settings/practice-jurisdictions";
import { detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { LIMITS } from "@/api/lib/limits";
import { publishMcpToolProjectionChange } from "@/api/mcp/tool-freshness";

const practiceJurisdictionSchema = v.object({
  countryCode: v.pipe(
    v.string(),
    v.minLength(2),
    v.maxLength(2),
    v.regex(/^[A-Za-z]{2}$/u),
    v.description("ISO 3166-1 alpha-2 country code"),
  ),
  isPrimary: v.pipe(
    v.boolean(),
    v.description("Whether this is the organization's primary jurisdiction"),
  ),
});

const config = {
  effect: "write",
  contract: "replace",
  precondition: {
    type: "deferred",
    baselineId:
      "apps/api/src/handlers/organization-settings/practice-jurisdictions/update.ts",
  },
  description:
    "Set the practice jurisdictions for the user's stella organization. " +
    "Call this when the org's practice jurisdictions are empty (e.g., the " +
    "user signed up via an OAuth client and skipped onboarding). Pass an " +
    "array of {countryCode, isPrimary}; exactly one entry should be primary.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  mcp: { type: "tool", name: "set_practice_jurisdictions" },
  body: v.object({
    practiceJurisdictions: v.pipe(
      v.array(practiceJurisdictionSchema),
      v.maxLength(LIMITS.practiceJurisdictionsPerOrganization),
      v.description(
        "Practice jurisdictions for this organization. countryCode is an " +
          "ISO 3166-1 alpha-2 code; exactly one entry should set isPrimary " +
          "to true.",
      ),
    ),
  }),
} satisfies HandlerConfig;

const updatePracticeJurisdictions = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const primaryCount = body.practiceJurisdictions.filter(
      (jurisdiction) => jurisdiction.isPrimary,
    ).length;

    if (primaryCount > 1) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Only one jurisdiction can be primary",
        }),
      );
    }

    const practiceJurisdictions = normalizePracticeJurisdictions(
      body.practiceJurisdictions,
    );

    yield* Result.await(
      safeDb(async (tx) => {
        await upsertPracticeJurisdictions({
          organizationId: session.activeOrganizationId,
          practiceJurisdictions,
          recordAuditEvent,
          tx,
        });
      }),
    );

    identifyOrganizationJurisdictions(
      session.activeOrganizationId,
      practiceJurisdictions,
    );
    afterCommit(() => {
      detached(
        async () =>
          await publishMcpToolProjectionChange({
            organizationId: session.activeOrganizationId,
          }),
        "mcp.practice-jurisdiction-tool-projection",
      );
    });

    return Result.ok({ practiceJurisdictions });
  },
);

export default updatePracticeJurisdictions;
