import { describe, expect, test } from "bun:test";

import { UI_LOCALES } from "@stll/locales";

import { CATALOGS } from "./catalogs";
import { at, webCatalog } from "./tests/helpers/web-catalog";

// The same way in reads the same on the web and on the phone. Email is the
// web's own form there, so its button has no counterpart here.
describe.each(UI_LOCALES)("the ways into stella in %s", (locale) => {
  const web = webCatalog(locale);
  const { signIn } = CATALOGS[locale];

  test("single sign-on reads as on the web", () => {
    expect(at(web, ["session", "sso", "continueWithSso"])).toBe(
      signIn.continueWithSso,
    );
  });

  test.each([
    "continueWithGoogle",
    "continueWithMicrosoft",
    "continueWithApple",
  ] as const)("%s reads as on the web", (label) => {
    expect(at(web, ["auth", label])).toBe(signIn[label]);
  });
});
