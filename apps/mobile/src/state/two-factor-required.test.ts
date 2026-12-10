import { describe, expect, test } from "bun:test";

import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import { SignedOutError } from "@/connection/errors";
import { ApiRequestError } from "@/state/api-request";

import { needsTwoFactorSetup } from "./two-factor-required";

describe("a refusal that asks for two-factor setup", () => {
  test("is the organization's two-factor refusal by its code", () => {
    expect(
      needsTwoFactorSetup(
        new ApiRequestError({
          message: "refused",
          status: 403,
          code: TWO_FACTOR_SETUP_REQUIRED_CODE,
        }),
      ),
    ).toBe(true);
  });

  test("is not any other refusal, a coded one or a signed-out session", () => {
    expect(
      needsTwoFactorSetup(
        new ApiRequestError({ message: "refused", status: 403 }),
      ),
    ).toBe(false);
    expect(
      needsTwoFactorSetup(
        new ApiRequestError({
          message: "refused",
          status: 403,
          code: "sso_sign_in_required",
        }),
      ),
    ).toBe(false);
    expect(needsTwoFactorSetup(new SignedOutError({ message: "ended" }))).toBe(
      false,
    );
  });
});
