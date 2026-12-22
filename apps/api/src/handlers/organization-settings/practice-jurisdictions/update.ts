import { Result } from "better-result";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { changePracticeJurisdictions } from "@/api/handlers/organization-settings/practice-jurisdictions";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const countryCodeSchema = v.pipe(
  v.string(),
  v.minLength(2),
  v.maxLength(2),
  v.regex(/^[A-Za-z]{2}$/u),
  v.description("ISO 3166-1 alpha-2 country code"),
);

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Add practice jurisdictions to the user's stella organization, remove " +
    "others, or choose the primary one; every country you do not name stays " +
    "as it is. A country already listed is skipped, and removing one that is " +
    "not listed succeeds, so the same change can be sent again. Exactly one " +
    "listed country is primary: the first one, until another is chosen. The " +
    "change is refused whole when it would take the list over its limit.",
  permissions: { organizationSettings: ["update"] },
  realtime: organizationResourceSetUpdates(RESOURCE_TYPE.ORGANIZATION),
  accountAccess: ACCOUNT_ACCESS.standard,
  mcp: { type: "covered", by: "set_practice_jurisdictions" },
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["organizationSettings"],
  },
  body: v.strictObject({
    add: v.pipe(
      v.array(countryCodeSchema),
      v.maxLength(LIMITS.practiceJurisdictionsPerOrganization),
      v.description("Countries to add; empty when the change adds none"),
    ),
    remove: v.pipe(
      v.array(countryCodeSchema),
      v.maxLength(LIMITS.practiceJurisdictionsPerOrganization),
      v.description("Countries to remove; empty when the change removes none"),
    ),
    primary: v.optional(
      v.pipe(
        countryCodeSchema,
        v.description(
          "Country to make primary, added when it is not listed. Omit to " +
            "keep the current one.",
        ),
      ),
    ),
  }),
} satisfies HandlerConfig;

const updatePracticeJurisdictions = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const outcome = yield* Result.await(
      safeDb(
        async (tx) =>
          await changePracticeJurisdictions({
            organizationId: session.activeOrganizationId,
            add: body.add,
            remove: body.remove,
            primary: body.primary,
            recordAuditEvent,
            tx,
          }),
      ),
    );
    if (outcome.type === "unknown") {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "practice_jurisdiction_unknown",
          message: `Unknown country code: ${outcome.countryCodes.join(", ")}`,
          hint: "Use ISO 3166-1 alpha-2 codes, such as GB for the United Kingdom.",
        }),
      );
    }
    if (outcome.type === "full") {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "practice_jurisdiction_limit_reached",
          message: `The organization lists ${outcome.total} jurisdictions; at most ${LIMITS.practiceJurisdictionsPerOrganization} fit`,
          hint: "Remove a jurisdiction you no longer need first.",
        }),
      );
    }
    return Result.ok({ practiceJurisdictions: outcome.practiceJurisdictions });
  },
);

export default updatePracticeJurisdictions;
