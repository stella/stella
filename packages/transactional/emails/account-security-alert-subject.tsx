import { panic } from "better-result";

import { getTranslator } from "../i18n/translate";
import type { SupportedLang } from "../i18n/translate";
import type { SecurityAlertEvent } from "./account-security-alert";

export const subject = (
  event: SecurityAlertEvent,
  lang: SupportedLang,
): string => {
  const t = getTranslator(lang);
  switch (event.type) {
    case "two-factor-enabled":
      return t("securityAlert.twoFactorEnabled.subject");
    case "two-factor-disabled":
      return t("securityAlert.twoFactorDisabled.subject");
    case "two-factor-backup-codes-regenerated":
      return t("securityAlert.twoFactorBackupCodesRegenerated.subject");
    case "sign-in-method-unlinked":
      return t("securityAlert.signInMethodUnlinked.subject");
    case "organization-role-elevated":
      return t("securityAlert.organizationRoleElevated.subject", {
        organizationName: event.organizationName,
      });
    default:
      event satisfies never;
      return panic("Unknown security alert event");
  }
};
