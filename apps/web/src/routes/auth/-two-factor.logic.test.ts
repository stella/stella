import { describe, expect, test } from "bun:test";

import { signInAgainTarget } from "./-two-factor.logic";

const step = {
  hash: "",
  linkProvider: undefined,
  redirectTo: "/workspaces?tab=mine",
  searchStr: "",
};

describe("starting a sign-in again from its second step", () => {
  test("returns to the address step with the page it was for", () => {
    expect(signInAgainTarget(step)).toEqual({
      to: "/auth",
      search: { redirectTo: step.redirectTo },
      replace: true,
    });
  });

  test("keeps the signed request of a connecting app as it came", () => {
    const signed = "client_id=app&scope=a+b&sig=x%2By";
    const hash = `oauth_query=${encodeURIComponent(signed)}`;
    for (const received of [
      { ...step, hash },
      { ...step, searchStr: `?${signed}` },
    ]) {
      const target = signInAgainTarget(received);
      expect(target.to).toBe("/auth");
      expect(
        new URLSearchParams("hash" in target ? target.hash : "").get(
          "oauth_query",
        ),
      ).toBe(signed);
    }
  });

  test("starts an account link over instead of forgetting it", () => {
    expect(signInAgainTarget({ ...step, linkProvider: "google" })).toEqual({
      to: "/auth/error",
      search: {
        error: "account_not_linked",
        linkProvider: "google",
        redirectTo: step.redirectTo,
      },
      replace: true,
    });
  });
});
