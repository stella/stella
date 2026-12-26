import { redirect } from "@tanstack/react-router";
import * as v from "valibot";

import {
  optionalSearchStringSchema,
  routeSearchSchema,
} from "@/route-search-params";
import { movedSettings } from "@/routes/-moved-settings.logic";
import type { MovedSettingsAddress } from "@/routes/-moved-settings.logic";
import { ssoSetupSearchSchema } from "@/routes/_protected.settings/-organization.sso-search.logic";
import { toolsSearchSchema } from "@/routes/knowledge/-tools-search";

const LEGACY_ADMIN_ROUTE_ID_PREFIX = "/_protected/admin";

export const isLegacyAdminRouteId = (routeId: string): boolean =>
  routeId === LEGACY_ADMIN_ROUTE_ID_PREFIX ||
  routeId.startsWith(`${LEGACY_ADMIN_ROUTE_ID_PREFIX}/`);

export const organizationSettingsSearchSchema = routeSearchSchema({
  q: optionalSearchStringSchema(),
});

/** What a page an old address leads to may read from it: a member search, a
 *  tool to open, a step of the sign-in setup. */
export const movedSettingsSearchSchema = routeSearchSchema({
  ...organizationSettingsSearchSchema.entries,
  ...ssoSetupSearchSchema.entries,
  ...toolsSearchSchema.entries,
});

type MovedSettingsSearch = v.InferOutput<typeof movedSettingsSearchSchema>;

/** Where an old settings address leads, with its search and the setting it was
 *  about, so no redirect can omit either. */
export const organizationSettingsDestination = (
  pathname: string,
  search: MovedSettingsSearch,
) => {
  const { setting, to } = movedSettings(pathname);
  return { to, search, hash: setting ?? "" };
};

/** Sends whoever opened an old settings address to where its page went. */
export const redirectMovedSettings = (
  address: MovedSettingsAddress,
  search: object,
): void => {
  redirect({
    ...organizationSettingsDestination(
      address,
      v.parse(movedSettingsSearchSchema, search),
    ),
    replace: true,
    throw: true,
  });
};
