import { Result } from "better-result";
import * as v from "valibot";

import {
  BUSINESS_REGISTRY_LOOKUP_DETAILS,
  type BusinessRegistryLookupDetail,
} from "@stll/api-contract";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  BUSINESS_REGISTRY_SLUGS,
  LOOKUP_DETAIL_DESCRIPTION,
  validateRegistryLookupSelection,
} from "@/api/lib/business-registries/dispatch";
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

const querySchema = v.object({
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
  q: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(256),
    v.description(
      "Canonical identifier (e.g. company number, VAT number) or company name",
    ),
  ),
  detail: v.optional(
    v.pipe(
      v.union([v.literal(standardDetail), v.literal(fullDetail)]),
      v.description(LOOKUP_DETAIL_DESCRIPTION),
    ),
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
    const invalidSelection = validateRegistryLookupSelection(
      query.registry,
      query.detail,
      query.q,
      query.purpose,
    );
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
