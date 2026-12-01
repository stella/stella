import { describe, expect, test } from "bun:test";

import { ssoSignInReturnUrls } from "@stll/api-contract/sso";

import { ssoLookupEmail } from "./sso-sign-in.logic";

describe("ssoLookupEmail", () => {
  test.each([
    ["Jana.Novakova@Firm.Example.Test ", "jana.novakova@firm.example.test"],
    ["a@b.cz", "a@b.cz"],
  ])("%p reads as %p", (typed, expected) => {
    expect(ssoLookupEmail(typed)).toBe(expected);
  });

  test.each([
    "",
    "jana",
    "jana@",
    "jana@firm",
    "jana@firm.",
    "jana@firm.c",
    "a b@firm.cz",
    "a@@firm.cz",
  ])("%p is still partial", (typed) => {
    expect(ssoLookupEmail(typed)).toBeNull();
  });
});

describe("ssoSignInReturnUrls", () => {
  test("a failed callback returns to the same provider's screen with the original target", () => {
    const urls = ssoSignInReturnUrls({
      origin: "https://app.example.test",
      providerId: "sso_firm_1a2b3c4d",
      redirectTo: "/matters?tab=open",
    });

    expect(urls.callbackURL).toBe("https://app.example.test/matters?tab=open");
    const error = new URL(urls.errorCallbackURL);
    expect(error.origin).toBe("https://app.example.test");
    expect(error.pathname).toBe("/auth");
    expect(error.searchParams.get("sso")).toBe("sso_firm_1a2b3c4d");
    expect(error.searchParams.get("redirectTo")).toBe("/matters?tab=open");
  });

  test("a target that is not a path falls back to the start page", () => {
    const urls = ssoSignInReturnUrls({
      origin: "https://app.example.test",
      providerId: "sso_firm_1a2b3c4d",
      redirectTo: "https://elsewhere.example.test/",
    });

    expect(urls.callbackURL).toBe("https://app.example.test/");
    expect(new URL(urls.errorCallbackURL).searchParams.get("redirectTo")).toBe(
      "/",
    );
  });
});
