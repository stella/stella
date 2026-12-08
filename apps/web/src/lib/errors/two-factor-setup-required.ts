import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";
import { stellaToast } from "@stll/ui/toast";

import { getCoreTranslator } from "@/i18n/translator";
import { APIError } from "@/lib/errors/api";
import { isAuthFlowPathname } from "@/lib/redirect";

const TWO_FACTOR_REQUIRED_TOAST_ID = "two-factor-setup-required";
const TWO_FACTOR_SETUP_PATH = "/settings/account/security";

export const isTwoFactorSetupRequiredError = (error: unknown): boolean =>
  APIError.is(error) &&
  error.status === 403 &&
  error.code === TWO_FACTOR_SETUP_REQUIRED_CODE;

/**
 * Surfaces one persistent notice when the active organization started
 * requiring two-factor while the page was open, with the way to set it up.
 * The next navigation holds the member on account security until they do.
 */
export const notifyTwoFactorSetupRequired = (error: unknown): boolean => {
  if (
    !isTwoFactorSetupRequiredError(error) ||
    isAuthFlowPathname(window.location.pathname)
  ) {
    return false;
  }
  if (window.location.pathname === TWO_FACTOR_SETUP_PATH) {
    return true;
  }
  const t = getCoreTranslator();
  stellaToast.add({
    id: TWO_FACTOR_REQUIRED_TOAST_ID,
    title: t("session.twoFactor.setupRequiredTitle"),
    description: t("session.twoFactor.setupRequiredDescription"),
    type: "warning",
    timeout: 0,
    action: {
      label: t("session.twoFactor.setUp"),
      onClick: () => {
        window.location.assign(TWO_FACTOR_SETUP_PATH);
      },
    },
  });
  return true;
};
