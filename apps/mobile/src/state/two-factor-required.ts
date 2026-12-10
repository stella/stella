import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import type { ApiError } from "@/state/api-request";

/**
 * The organization requires two-factor authentication and this account has
 * not set it up; account security on the web is where it is done.
 */
export const needsTwoFactorSetup = (error: ApiError): boolean =>
  error._tag === "ApiRequestError" &&
  error.code === TWO_FACTOR_SETUP_REQUIRED_CODE;
