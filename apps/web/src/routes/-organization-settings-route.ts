import { redirect } from "@tanstack/react-router";
import type * as v from "valibot";

import {
  optionalSearchStringSchema,
  routeSearchSchema,
} from "@/route-search-params";
import { movedSettings } from "@/routes/-moved-settings.logic";
import type { MovedSettingsAddress } from "@/routes/-moved-settings.logic";

const LEGACY_ADMIN_ROUTE_ID_PREFIX = "/_protected/admin";

export const isLegacyAdminRouteId = (routeId: string): boolean =>
  routeId === LEGACY_ADMIN_ROUTE_ID_PREFIX ||
  routeId.startsWith(`${LEGACY_ADMIN_ROUTE_ID_PREFIX}/`);

export const organizationSettingsSearchSchema = routeSearchSchema({
  q: optionalSearchStringSchema(),
});

export type OrganizationSettingsSearch = v.InferOutput<
  typeof organizationSettingsSearchSchema
>;

/** Where an old settings address leads, with its search and the setting it was
 *  about, so no redirect can omit either. */
export const organizationSettingsDestination = (
  pathname: string,
  search: OrganizationSettingsSearch,
) => {
  const { setting, to } = movedSettings(pathname);
  return { to, search, hash: setting ?? "" };
};

/** Sends whoever opened an old settings address to where its page went. */
export const redirectMovedSettings = (
  address: MovedSettingsAddress,
  search: OrganizationSettingsSearch = {},
): void => {
  redirect({
    ...organizationSettingsDestination(address, search),
    replace: true,
    throw: true,
  });
};
