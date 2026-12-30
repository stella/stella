import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import { getCoreTranslator } from "@/i18n/translator";
import { pageNotices } from "@/lib/account/page-notices";
import { APIError } from "@/lib/errors/api";
import { isAuthFlowPathname } from "@/lib/redirect";

const TWO_FACTOR_SETUP_PATH = "/settings/account/security";

const isTwoFactorSetupRequiredError = (error: unknown): boolean =>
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
  pageNotices.setState({
    twoFactor: {
      compact: true,
      title: t("session.twoFactor.setupRequiredTitle"),
      description: t("session.twoFactor.pageNotice"),
      action: {
        label: t("session.twoFactor.startSetup"),
        onClick: () => {
          window.location.assign(TWO_FACTOR_SETUP_PATH);
        },
      },
    },
  });
  return true;
};
