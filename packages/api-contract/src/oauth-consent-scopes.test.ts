import { describe, expect, test } from "bun:test";

import {
  canSwitchOAuthScopeGroups,
  isVerifiedOAuthConsentClient,
  keptOAuthScopes,
  startingSwitchedOffGroups,
} from "./oauth-consent-scopes";

const WIDE = ["stella:read", "stella:matters_write", "stella:skills"];

/** What an app gets when the person presses Allow and touches nothing. */
const startingScopes = (request: {
  heldScopes?: string[];
  scopes: string[];
  verified: boolean;
}) =>
  keptOAuthScopes({
    ...request,
    switchedOff: startingSwitchedOffGroups({ heldScopes: [], ...request }),
  });

describe("what an app starts with", () => {
  test("a verified app gets what it asks for", () => {
    expect(startingScopes({ scopes: WIDE, verified: true })).toEqual(WIDE);
  });

  test("any other app gets neither changing nor using", () => {
    expect(startingScopes({ scopes: WIDE, verified: false })).toEqual([
      "stella:read",
    ]);
  });

  test("asking for changes alone is no way around it", () => {
    const scopes = ["offline_access", "stella:matters_write"];
    expect(canSwitchOAuthScopeGroups({ scopes, verified: false })).toBe(true);
    expect(startingScopes({ scopes, verified: false })).toEqual([
      "offline_access",
    ]);
    // A verified app has no switch there, so nothing of it can be left out.
    expect(canSwitchOAuthScopeGroups({ scopes, verified: true })).toBe(false);
  });

  test("an app that asks again keeps what it was given", () => {
    expect(
      startingScopes({ heldScopes: WIDE, scopes: WIDE, verified: false }),
    ).toEqual(WIDE);
    expect(
      startingScopes({
        heldScopes: ["stella:read", "stella:skills"],
        scopes: WIDE,
        verified: false,
      }),
    ).toEqual(["stella:read", "stella:skills"]);
  });

  test("a verified app keeps what was left off, and what it was given", () => {
    expect(
      startingScopes({
        heldScopes: ["stella:read"],
        scopes: WIDE,
        verified: true,
      }),
    ).toEqual(["stella:read"]);
    expect(
      startingScopes({
        heldScopes: ["stella:read", "stella:matters_write"],
        scopes: ["stella:read", "stella:matters_write", "stella:admin_write"],
        verified: true,
      }),
    ).toEqual(["stella:read", "stella:matters_write", "stella:admin_write"]);
  });

  test("holding one change does not carry another one in", () => {
    expect(
      startingScopes({
        heldScopes: ["stella:read", "stella:matters_write"],
        scopes: ["stella:read", "stella:matters_write", "stella:admin_write"],
        verified: false,
      }),
    ).toEqual(["stella:read"]);
  });
});

test("only a publisher stella vouches for is verified, whatever the name says", () => {
  expect(
    isVerifiedOAuthConsentClient({ type: "verified", brand: "claude" }),
  ).toBe(true);
  for (const type of ["unverified", "verified_unbranded"] as const) {
    expect(isVerifiedOAuthConsentClient({ type, name: "Claude" })).toBe(false);
  }
});
