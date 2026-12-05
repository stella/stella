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
import { searchEruFacilities } from "@/api/lib/business-registries/dispatch";
import {
  presentFacilityFilter,
  registryFacilityFilterSchema,
} from "@/api/lib/business-registries/facility-filter";
import { LOOKUP_BUSINESS_REGISTRY_PROJECTION } from "@/api/lib/chat/projections";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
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

const querySchema = v.strictObject({
  query: v.optional(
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
});

/** The refusal of a search that names no facility filter. */
export const NO_FACILITY_FILTER_HINT =
  "Pass city, street, cadastre, licence_type, status or an output bound; look a holder up with lookup_business_registry.";

/** The route; a scaling case passes a register search that makes no request. */
export const createBusinessRegistryEnergyLicencesRoute = (
  search: typeof searchEruFacilities = searchEruFacilities,
) =>
  createSafeRootHandler(
    {
      // Each call spends the deployment's and the organization's request budget.
      effect: "unverified",
      contract: "patch",
      description:
        "Search the Czech energy licence register by licensed facility: municipality, street or cadastral area (each matched from its start), licence type, status and installed electric or thermal output. " +
        "Set at least one facility filter; query narrows to one holder. A search matching more licences than one call reads is refused. Look a licence or holder up without a facility filter with lookup_business_registry and registry eru.",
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
    async function* ({ query: input, session }) {
      const { query: holder, ...facilityQuery } = input;
      const filter = presentFacilityFilter(facilityQuery);
      if (filter === null) {
        return yield* Result.err(
          new HandlerError({
            status: 400,
            code: "validation_error",
            message: "Set at least one facility filter.",
            hint: NO_FACILITY_FILTER_HINT,
          }),
        );
      }
      const result = await search({
        query: holder,
        facility: filter,
        observer: actionRequestObserver(
          session.activeOrganizationId,
          ACTION_COST_CALL_KIND.registryRequest,
        ),
        organizationId: session.activeOrganizationId,
        permit: grantThirdPartyOutboundPermit(),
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
