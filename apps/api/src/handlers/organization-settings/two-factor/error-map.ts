import { panic } from "better-result";

import { TWO_FACTOR_SETTINGS_REFUSAL_CODE } from "@stll/api-contract/two-factor-policy";

import type { TwoFactorPolicyError } from "@/api/lib/db/two-factor-policy";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const mapTwoFactorPolicyError = (
  error: TwoFactorPolicyError,
): HandlerError => {
  switch (error.reason) {
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.enablerNotCovered:
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.ownTwoFactorReset:
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberNotEnrolled:
      return new HandlerError({
        status: 400,
        code: error.reason,
        message: error.message,
      });
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.signInRequired:
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberRoleOutranks:
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberInOtherOrganizations:
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.actorNotPermitted:
      return new HandlerError({
        status: 403,
        code: error.reason,
        message: error.message,
      });
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberNotFound:
      return new HandlerError({
        status: 404,
        code: error.reason,
        message: error.message,
      });
    default:
      error.reason satisfies never;
      return panic("Unhandled two-factor policy error reason");
  }
};
