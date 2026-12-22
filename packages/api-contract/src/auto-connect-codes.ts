/** Every refusal the auto-connect settings answer with. */
export const AUTO_CONNECT_SETTINGS_REFUSAL_CODE = {
  /** The organization already trusts the most issuers it may. */
  issuerLimitReached: "auto_connect_issuer_limit_reached",
  /** The issuer is not one this organization trusts. */
  issuerNotFound: "auto_connect_issuer_not_found",
} as const;

export type AutoConnectSettingsRefusalCode =
  (typeof AUTO_CONNECT_SETTINGS_REFUSAL_CODE)[keyof typeof AUTO_CONNECT_SETTINGS_REFUSAL_CODE];
