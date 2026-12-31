import { SELF_SERVE_FEATURE_IDS } from "@stll/api-contract/feature-enrolments";

import type { SettingsNavAccess } from "@/routes/_protected.settings/-components/settings-shell/settings-nav";

/** An owner to whom every gate is open. */
export const ALL_OPEN = {
  role: "owner",
  memory: true,
  beta: true,
  previews: SELF_SERVE_FEATURE_IDS,
  citationCheck: true,
  timeBilling: true,
  usage: true,
  sharepoint: true,
  addService: true,
  browserExtension: true,
  browserSites: true,
  alwaysAllowed: true,
  deleteOrganization: true,
  localRuns: true,
  memberColumns: true,
  providerSettings: true,
  ssoProvider: true,
  practice: [{ countryCode: "CZ", isPrimary: true }],
} satisfies SettingsNavAccess;
