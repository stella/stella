/**
 * Every order in which organization settings are saved. Writes that share one
 * reach the server one at a time, in the order they were made; writes with
 * different ones do not wait for each other.
 */
export const SETTINGS_SAVE_ORDER = {
  aiConfig: "settings:ai-config",
  billingDrafts: "settings:billing-drafts",
  dataBoxes: "settings:data-boxes",
  deepLKey: "settings:deepl-key",
  documentTypes: "settings:document-types",
  organizationSettings: "settings:organization-settings",
  sharepoint: "settings:sharepoint",
  webSearchKeys: "settings:web-search-keys",
  anonymizationDenyList: (organizationId: string) =>
    `settings:anonymization-deny-list:${organizationId}` as const,
  letterhead: (organizationId: string) =>
    `settings:letterhead:${organizationId}` as const,
  numberSeries: (organizationId: string) =>
    `settings:number-series:${organizationId}` as const,
  sellerProfiles: (organizationId: string) =>
    `settings:seller-profiles:${organizationId}` as const,
  timePolicy: (organizationId: string) =>
    `settings:time-policy:${organizationId}` as const,
  vatRates: (organizationId: string) =>
    `settings:vat-rates:${organizationId}` as const,
} as const;

type SaveOrderOf<TEntry> = TEntry extends (organizationId: string) => infer TId
  ? TId
  : TEntry;

export type SettingsSaveOrder = SaveOrderOf<
  (typeof SETTINGS_SAVE_ORDER)[keyof typeof SETTINGS_SAVE_ORDER]
>;
