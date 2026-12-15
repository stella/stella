import { describe, expect, it } from "bun:test";

import { bunPackagePath, bunPackagePathEndsWith } from "./bun-package-path";

describe("Bun package paths", () => {
  const cases = [
    { path: "alpha", names: ["alpha"] },
    { path: "mail/alpha", names: ["mail", "alpha"] },
    { path: "@scope/alpha", names: ["@scope/alpha"] },
    {
      path: "@scope/router/seroval-plugins",
      names: ["@scope/router", "seroval-plugins"],
    },
    { path: "mail/@scope/alpha", names: ["mail", "@scope/alpha"] },
    { path: "mail//alpha/", names: ["mail", "alpha"] },
    { path: "mail/@scope", names: ["mail"] },
    { path: "@vendor//example", names: ["@vendor/example"] },
  ] as const;

  for (const { path, names } of cases) {
    it(`reads ${path}`, () => {
      expect(bunPackagePath(path)).toEqual([...names]);
    });
  }
});

describe("Bun package path suffixes", () => {
  it("matches a package at the top level or nested", () => {
    expect(bunPackagePathEndsWith(["mail"], ["mail"])).toBe(true);
    expect(bunPackagePathEndsWith(["host", "mail"], ["mail"])).toBe(true);
    expect(
      bunPackagePathEndsWith(["host", "@scope/mail"], ["@scope/mail"]),
    ).toBe(true);
  });

  it("never matches a scoped namesake or a partial name", () => {
    expect(bunPackagePathEndsWith(["@vendor/mail"], ["mail"])).toBe(false);
    expect(bunPackagePathEndsWith(["mailer"], ["mail"])).toBe(false);
    expect(bunPackagePathEndsWith(["mail", "host"], ["mail"])).toBe(false);
  });

  it("matches a suffix of several packages in order", () => {
    expect(
      bunPackagePathEndsWith(["host", "outer", "inner"], ["outer", "inner"]),
    ).toBe(true);
    expect(
      bunPackagePathEndsWith(["host", "inner", "outer"], ["outer", "inner"]),
    ).toBe(false);
  });

  it("needs a non-empty suffix no longer than the path", () => {
    expect(bunPackagePathEndsWith(["mail"], [])).toBe(false);
    expect(bunPackagePathEndsWith(["mail"], ["host", "mail"])).toBe(false);
  });
});
