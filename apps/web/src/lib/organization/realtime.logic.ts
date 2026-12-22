import type { QueryKey } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { OrganizationRealtimeEvent } from "@stll/api-contract";

import {
  allBillingCodesQueryRoot,
  allRatesQueryRoot,
  allTimeEntriesQueryRoot,
  contactsQueryRoot,
  sellerProfilesQueryRoot,
} from "@/lib/resource-query-roots.logic";

/**
 * The organization-wide queries an organization event refreshes in every tab,
 * whatever page it shows. A matter's own views refresh through that matter's
 * stream instead; a resource type with no organization-wide view refreshes
 * nothing here. Team and client rate cards and team billing codes refresh
 * through their registered readers; what they change in every matter is
 * listed here.
 */
export const organizationEventQueryKeys = (
  event: OrganizationRealtimeEvent,
  organizationId: string,
): QueryKey[] => {
  if (event.resourceType === RESOURCE_TYPE.CONTACT) {
    // Every list, page and picker of this organization's address book.
    return [[...contactsQueryRoot(), organizationId]];
  }
  if (
    event.resourceType === RESOURCE_TYPE.RATE_TABLE ||
    event.resourceType === RESOURCE_TYPE.RATE_ENTRY
  ) {
    // A team or client card prices time in any matter without its own
    // default table, so every matter's resolved rates may change.
    return [allRatesQueryRoot()];
  }
  if (event.resourceType === RESOURCE_TYPE.BILLING_CODE) {
    // Every matter's code list also lists the team's codes.
    return [allBillingCodesQueryRoot()];
  }
  if (event.resourceType === RESOURCE_TYPE.TIME_ENTRY) {
    // Submitting, approving, returning and confirming a timer change time in
    // any matter: its lists and totals. The person's own week and the approval
    // queue refresh through their registered readers.
    return [allTimeEntriesQueryRoot()];
  }
  if (event.resourceType === RESOURCE_TYPE.SELLER_PROFILE) {
    // The settings list, each profile and its logo.
    return [sellerProfilesQueryRoot(organizationId)];
  }
  return [];
};
