import { Result } from "better-result";
import * as v from "valibot";

import {
  BUSINESS_REGISTRY_LOOKUP_DETAILS,
  type BusinessRegistryLookupDetail,
  DEFAULT_BUSINESS_REGISTRY_LOOKUP_DETAIL,
} from "@stll/api-contract";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  BUSINESS_REGISTRY_SLUGS,
  LOOKUP_DETAIL_DESCRIPTION,
  type RegistrySelectionFields,
  validateRegistryLookupSelection,
} from "@/api/lib/business-registries/dispatch";
import {
  type RegistryFacilityFilter,
  registryFacilityFilterSchema,
} from "@/api/lib/business-registries/facility-filter";
import { lookupBusinessRegistryShared } from "@/api/lib/business-registries/registry-lookup";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import { loadWebSearchProvidersForOrg } from "@/api/lib/web-search/load-org-keys";

// A tuple of literals keeps each option in the route types, where a mapped
// array widens to `never`; `satisfies` fails when the contract list changes.
const [standardDetail, fullDetail] =
  BUSINESS_REGISTRY_LOOKUP_DETAILS satisfies readonly [
    BusinessRegistryLookupDetail,
    BusinessRegistryLookupDetail,
  ];

/**
 * A facility filter matches the start of the register's value, so the
 * first 64 bytes of a municipality, street or cadastral area name find what
 * the whole name would.
 */
const facilityText = (description: string) =>
  v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(64),
    v.maxBytes(64),
    v.description(description),
  );

/** An output in MW as the register writes it: no plant reaches 100 GW. */
const megawatts = (description: string) =>
  v.pipe(
    v.string(),
    v.regex(/^\d{1,5}(?:\.\d{1,6})?$/u),
    v.toNumber(),
    v.minValue(0),
    v.description(`${description} in MW (eru)`),
  );

type LookupQuery = v.InferOutput<typeof querySchema>;

// The query string is flat; the shared lookup takes one facility filter.
const facilityOf = (query: LookupQuery): RegistryFacilityFilter | undefined => {
  const facility = {
    city: query.facilityCity,
    street: query.facilityStreet,
    cadastre: query.facilityCadastre,
    licence_type: query.facilityLicenceType,
    status: query.facilityStatus,
    min_electric_mw: query.facilityMinElectricMw,
    max_electric_mw: query.facilityMaxElectricMw,
    min_thermal_mw: query.facilityMinThermalMw,
    max_thermal_mw: query.facilityMaxThermalMw,
  };
  return Object.values(facility).some((value) => value !== undefined)
    ? facility
    : undefined;
};

const querySchema = v.strictObject({
  purpose: v.optional(
    v.pipe(
      v.literal("commercial-register-extract"),
      v.description(
        "Explicit request for the current ORSR commercial-register extract.",
      ),
    ),
  ),
  registry: v.pipe(
    v.picklist(BUSINESS_REGISTRY_SLUGS),
    v.description("Business register to query"),
  ),
  // An identifier or a company name; its UTF-8 bytes are capped too, so the
  // query string stays within what the edge admits beside the filters.
  q: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(256),
      v.maxBytes(320),
      v.description(
        "Canonical identifier (e.g. company number, VAT number) or company name; required unless a facility filter is set (eru)",
      ),
    ),
  ),
  facilityCity: v.optional(facilityText("Facility municipality (eru)")),
  facilityStreet: v.optional(facilityText("Facility street (eru)")),
  facilityCadastre: v.optional(
    facilityText("Facility cadastral area code or name (eru)"),
  ),
  facilityLicenceType: registryFacilityFilterSchema.entries.licence_type,
  facilityStatus: registryFacilityFilterSchema.entries.status,
  facilityMinElectricMw: v.optional(megawatts("Minimum electric output")),
  facilityMaxElectricMw: v.optional(megawatts("Maximum electric output")),
  facilityMinThermalMw: v.optional(megawatts("Minimum thermal output")),
  facilityMaxThermalMw: v.optional(megawatts("Maximum thermal output")),
  detail: v.optional(
    v.pipe(
      v.union([v.literal(standardDetail), v.literal(fullDetail)]),
      v.description(LOOKUP_DETAIL_DESCRIPTION),
    ),
    DEFAULT_BUSINESS_REGISTRY_LOOKUP_DETAIL,
  ),
});

const businessRegistriesLookup = createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "Look up a company in a public business register. Pass a canonical " +
      "identifier (company/registration number, VAT number) for an exact " +
      "match, or a company name to search where the register supports it.",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "tool", name: "lookup_business_registry" },
    access: "read",
    query: querySchema,
  },
  async function* ({ query, scopedDb, session }) {
    const invalidSelection = validateRegistryLookupSelection({
      registry: query.registry,
      detail: query.detail,
      query: query.q,
      purpose: query.purpose,
      fields: {
        query: "q",
        detail: "detail",
      } satisfies RegistrySelectionFields<typeof query>,
    });
    if (invalidSelection) {
      return Result.err(invalidSelection);
    }
    const observer = actionRequestObserver(
      session.activeOrganizationId,
      ACTION_COST_CALL_KIND.registryRequest,
    );
    const result = await lookupBusinessRegistryShared({
      observer,
      permit: grantThirdPartyOutboundPermit(),
      scopedDb,
      organizationId: session.activeOrganizationId,
      registry: query.registry,
      q: query.q,
      facility: facilityOf(query),
      detail: query.detail,
      loadWebSearch: async () =>
        await Result.tryPromise({
          try: async () => {
            const { webSearchProvider } = await scopedDb(async (tx) =>
              loadWebSearchProvidersForOrg(tx, session.activeOrganizationId),
            );
            return webSearchProvider === null
              ? null
              : {
                  provider: webSearchProvider,
                  observer: actionRequestObserver(
                    session.activeOrganizationId,
                    ACTION_COST_CALL_KIND.webSearchRequest,
                  ).onRequest,
                };
          },
          catch: (cause) =>
            new Error("Could not load web search configuration", { cause }),
        }),
    });
    if (Result.isError(result)) {
      return yield* Result.err(result.error);
    }
    return Result.ok(result.value);
  },
);

export default businessRegistriesLookup;
