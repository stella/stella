import { Result } from "better-result";
import * as v from "valibot";

import { businessRegistryQuerySchema } from "@stll/api-contract/domain-schemas";
import { numberFromString } from "@stll/api-contract/http-input";

import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { executeRegistryLookup } from "@/api/lib/business-registries/dispatch";
import {
  presentFacilityFilter,
  registryFacilityFilterSchema,
} from "@/api/lib/business-registries/facility-filter";
import { lookupBusinessRegistryShared } from "@/api/lib/business-registries/registry-lookup";
import { LOOKUP_BUSINESS_REGISTRY_PROJECTION } from "@/api/lib/chat/projections";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";

const facility = registryFacilityFilterSchema.entries;

const megawatts = (description: string) =>
  v.optional(
    numberFromString(
      v.pipe(v.number(), v.minValue(0), v.description(`${description} in MW`)),
    ),
  );

const querySchema = v.object({
  q: v.optional(
    v.pipe(
      businessRegistryQuerySchema,
      v.description("Narrow to one holder by IČO or the start of its name."),
    ),
  ),
  city: facility.city,
  street: facility.street,
  cadastre: facility.cadastre,
  licence_type: facility.licence_type,
  status: facility.status,
  min_electric_mw: megawatts("Minimum electric output"),
  max_electric_mw: megawatts("Maximum electric output"),
  min_thermal_mw: megawatts("Minimum thermal output"),
  max_thermal_mw: megawatts("Maximum thermal output"),
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.mcpListPageSizeMax),
        v.description("Max licences to read."),
      ),
    ),
  ),
});

/** The route; a scaling case passes a register search that makes no request. */
export const createBusinessRegistryEnergyLicencesRoute = (
  executeLookup?: typeof executeRegistryLookup,
) =>
  createSafeRootHandler(
    {
      // Each call spends the deployment's and the organization's request budget.
      effect: "unverified",
      contract: "patch",
      description:
        "Search the Czech energy licence register by licensed facility: municipality, street or cadastral area (each matched from its start), licence type, status and installed electric or thermal output. " +
        "Set at least one facility filter; q narrows to one holder. Look a licence or holder up without a facility filter with lookup_business_registry and registry eru.",
      permissions: { workspace: ["read"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: {
        type: "capability",
        readClass: "tenant",
        reason: "contact_directory",
        consumesServices: true,
      },
      access: "read",
      query: querySchema,
      response: safeHandlerResponseSchemas(LOOKUP_BUSINESS_REGISTRY_PROJECTION),
    },
    async function* ({ query, scopedDb, session }) {
      const { q, limit, ...facilityQuery } = query;
      const filter = presentFacilityFilter(facilityQuery);
      if (filter === null) {
        return yield* Result.err(
          new HandlerError({
            status: 400,
            code: "validation_error",
            message: "Set at least one facility filter.",
            hint: "Pass city, street, cadastre, licence_type, status or an output bound; look a holder up with lookup_business_registry.",
          }),
        );
      }
      const result = await lookupBusinessRegistryShared({
        observer: actionRequestObserver(
          session.activeOrganizationId,
          ACTION_COST_CALL_KIND.registryRequest,
        ),
        permit: grantThirdPartyOutboundPermit(),
        scopedDb,
        organizationId: session.activeOrganizationId,
        registry: "eru",
        q,
        facility: filter,
        limit,
        executeLookup,
        // A facility search never falls back to a web name search.
        loadWebSearch: async () => await Promise.resolve(Result.ok(null)),
      });
      if (Result.isError(result)) {
        return yield* Result.err(result.error);
      }
      return Result.ok(result.value);
    },
  );

const businessRegistryEnergyLicences =
  createBusinessRegistryEnergyLicencesRoute();
export default businessRegistryEnergyLicences;
