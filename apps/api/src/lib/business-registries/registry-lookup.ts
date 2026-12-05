import { Result } from "better-result";

import type { BusinessRegistryLookupDetail } from "@stll/api-contract";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { getOrganizationRegistryHandler } from "@/api/lib/business-registries/credentials";
import {
  BUSINESS_REGISTRY_DISPATCH,
  executeRegistryLookup,
  registryConfigurationRequired,
  unsupportedFacilityFilter,
} from "@/api/lib/business-registries/dispatch";
import type {
  BusinessRegistrySlug,
  LoadRegistryWebSearch,
  RegistryLookupResponse,
  RegistryNameSearchFilters,
} from "@/api/lib/business-registries/dispatch";
import type { RegistryFacilityFilter } from "@/api/lib/business-registries/facility-filter";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type LookupBusinessRegistryProps = {
  observer: RegistryRequestObservation;
  permit: ThirdPartyOutboundPermit;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  registry: BusinessRegistrySlug;
  /** Optional only with `facility` on a register that searches facilities. */
  q?: string | undefined;
  facility?: RegistryFacilityFilter | undefined;
  detail?: BusinessRegistryLookupDetail | undefined;
  /** Most hits a search reads; a lookup returns at most one. */
  limit?: number | undefined;
  searchFilters?: RegistryNameSearchFilters | undefined;
  executeLookup?: typeof executeRegistryLookup | undefined;
  loadWebSearch: LoadRegistryWebSearch;
};

// Native-tool preferences control discovery, not access to public records.
export const lookupBusinessRegistryShared = async ({
  observer,
  permit,
  scopedDb,
  organizationId,
  registry,
  q,
  facility,
  detail,
  limit,
  searchFilters,
  executeLookup = executeRegistryLookup,
  loadWebSearch,
}: LookupBusinessRegistryProps): Promise<
  Result<RegistryLookupResponse, HandlerError>
> => {
  // An input the register cannot take is refused before its configuration
  // is read: no credential makes it valid.
  if (
    facility !== undefined &&
    BUSINESS_REGISTRY_DISPATCH[registry].facilitySearch === undefined
  ) {
    return Result.err(unsupportedFacilityFilter(registry));
  }
  const configured = await Result.tryPromise({
    try: async () =>
      await getOrganizationRegistryHandler({
        scopedDb,
        organizationId,
        registry,
      }),
    catch: (cause) =>
      new HandlerError({
        status: 500,
        message: "Could not load registry configuration",
        cause,
      }),
  });
  if (configured.isErr()) {
    return Result.err(configured.error);
  }
  const handler = configured.value;
  if (!handler.isDeployAvailable()) {
    return Result.err(registryConfigurationRequired(registry));
  }

  const result = await executeLookup({
    handler,
    query: q,
    facility,
    detail,
    ...(limit === undefined ? {} : { limit }),
    ...(searchFilters === undefined ? {} : { searchFilters }),
    observer,
    organizationId,
    permit,
    loadWebSearch,
  });
  if (result instanceof HandlerError) {
    return Result.err(result);
  }
  return Result.ok(result);
};
