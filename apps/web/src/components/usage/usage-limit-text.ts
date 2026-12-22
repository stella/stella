import type { TranslationKey } from "@/i18n/types";

export type UsageLimitExceededReason =
  "no_entitlement" | "usage_limit_exceeded" | "entitlement_inactive";

export const USAGE_LIMIT_TITLE_KEYS = {
  entitlement_inactive:
    "settings.organization.usageLimitTitleEntitlementInactive",
  no_entitlement: "settings.organization.usageLimitTitleNoEntitlement",
  usage_limit_exceeded:
    "settings.organization.usageLimitTitleUsageLimitExceeded",
} as const satisfies Record<UsageLimitExceededReason, TranslationKey>;

export const USAGE_LIMIT_DESCRIPTION_KEYS = {
  entitlement_inactive:
    "settings.organization.usageLimitDescriptionEntitlementInactive",
  no_entitlement: "settings.organization.usageLimitDescriptionNoEntitlement",
  usage_limit_exceeded:
    "settings.organization.usageLimitDescriptionUsageLimitExceeded",
} as const satisfies Record<UsageLimitExceededReason, TranslationKey>;
