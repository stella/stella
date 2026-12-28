import type { TranslationKey } from "@/i18n/types";
import type { FileRouteTypes } from "@/routeTree.gen";

/*
 * Every settings address that has no page of its own any more, and where its
 * page went. The redirects, the loading view drawn while they run and the
 * tests all read this list; an address is moved here and nowhere else.
 *
 * The addresses stay for bookmarks, sent links and older desktop builds until
 * 30 June 2027. After that, delete this file with the routes that read it.
 */

type MovedSettings = {
  to: FileRouteTypes["to"];
  /** The setting on that page the old address was about. */
  setting?: TranslationKey;
};

export const MOVED_SETTINGS = {
  "/settings/account/beta": {
    to: "/settings/account/profile",
    setting: "settings.account.beta",
  },
  "/settings/account/desktop": { to: "/settings/account/connections" },
  "/settings/organization": { to: "/settings/organization/general" },
  "/settings/organization/catalogue": { to: "/knowledge/tools" },
  "/settings/organization/connections": {
    to: "/settings/organization/sharepoint",
  },
  "/settings/organization/number-series": {
    to: "/settings/organization/billing",
    setting: "billing.numberSeries.title",
  },
  "/admin": { to: "/settings/organization/general" },
  "/admin/ai": { to: "/settings/organization/models" },
  "/admin/anonymization": { to: "/settings/organization/anonymization" },
  "/admin/audit-logs": { to: "/settings/organization/audit-logs" },
  "/admin/billing": { to: "/settings/organization/billing" },
  "/admin/catalogue": { to: "/knowledge/tools" },
  "/admin/connections": { to: "/settings/organization/sharepoint" },
  "/admin/dictation": { to: "/settings/organization/dictation" },
  "/admin/document-types": { to: "/settings/organization/document-types" },
  "/admin/general": { to: "/settings/organization/general" },
  "/admin/matter-numbering": { to: "/settings/organization/matter-numbering" },
  "/admin/members": { to: "/settings/organization/members" },
  "/admin/number-series": {
    to: "/settings/organization/billing",
    setting: "billing.numberSeries.title",
  },
  "/admin/sso": { to: "/settings/organization/sso" },
  "/admin/tools": { to: "/settings/organization/tools" },
  "/admin/two-factor": { to: "/settings/organization/two-factor" },
  "/admin/usage": { to: "/settings/organization/usage" },
} as const satisfies Record<string, MovedSettings>;

export type MovedSettingsAddress = keyof typeof MOVED_SETTINGS;

const isMovedSettingsAddress = (
  address: string,
): address is MovedSettingsAddress => Object.hasOwn(MOVED_SETTINGS, address);

/** Where an old address leads; one that never was opens General. */
export const movedSettings = (pathname: string): MovedSettings => {
  const address = pathname.replace(/\/$/u, "");
  return MOVED_SETTINGS[isMovedSettingsAddress(address) ? address : "/admin"];
};
