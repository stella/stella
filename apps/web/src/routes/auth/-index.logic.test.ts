import { describe, expect, test } from "bun:test";

import { SSO_CALLBACK_ERROR_CODES } from "@stll/api-contract/sso";

import { signInScreen } from "./-index.logic";

describe("signInScreen", () => {
  test("no SSO parameters show the sign-in options", () => {
    expect(signInScreen({ sso: undefined, error: undefined })).toEqual({
      type: "options",
    });
    expect(signInScreen({ sso: " ", error: "" })).toEqual({ type: "options" });
  });

  test("a provider link opens that organization's screen", () => {
    expect(signInScreen({ sso: "sso_firm_1a2b", error: undefined })).toEqual({
      type: "organization",
      source: { by: "providerId", providerId: "sso_firm_1a2b" },
    });
  });

  test("the SSO requirement prompt opens the member's own organization", () => {
    expect(signInScreen({ sso: "required", error: undefined })).toEqual({
      type: "organization",
      source: { by: "member" },
    });
  });

  test.each(SSO_CALLBACK_ERROR_CODES)(
    "%s alone is an SSO error without a provider",
    (code) => {
      expect(signInScreen({ sso: undefined, error: code })).toEqual({
        type: "ssoError",
        code,
        source: null,
      });
    },
  );

  test("any error returned to a provider link is that provider's SSO error", () => {
    expect(
      signInScreen({ sso: "sso_firm_1a2b", error: "invalid_state" }),
    ).toEqual({
      type: "ssoError",
      code: "invalid_state",
      source: { by: "providerId", providerId: "sso_firm_1a2b" },
    });
  });

  test("an unrelated error without a provider leaves the options alone", () => {
    expect(signInScreen({ sso: undefined, error: "access_denied" })).toEqual({
      type: "options",
    });
  });
});
