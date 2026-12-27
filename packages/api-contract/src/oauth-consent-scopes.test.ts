import { describe, expect, test } from "bun:test";

import {
  isVerifiedOAuthConsentClient,
  keptOAuthScopes,
  oauthScopeSwitches,
} from "./oauth-consent-scopes";

const WIDE = ["stella:read", "stella:matters_write", "stella:skills"];

type Request = { heldScopes?: string[]; scopes: string[]; verified: boolean };

const switchesOf = (request: Request) =>
  oauthScopeSwitches({ heldScopes: [], ...request });

/** What an app gets when the person presses Allow and touches nothing. */
const startingScopes = (request: Request) =>
  keptOAuthScopes(request.scopes, switchesOf(request));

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
    expect(startingScopes({ scopes, verified: false })).toEqual([
      "offline_access",
    ]);
    // A verified app has no switch there, so nothing of it can be left out.
    expect(switchesOf({ scopes, verified: true })).toEqual([]);
  });

  test("asking for what was left off alone does not give it back", () => {
    const scopes = ["offline_access", "stella:matters_write"];
    expect(
      startingScopes({ heldScopes: ["stella:read"], scopes, verified: true }),
    ).toEqual(["offline_access"]);
    expect(
      startingScopes({ heldScopes: scopes, scopes, verified: true }),
    ).toEqual(scopes);
  });

  test("an app that asks again keeps what it was given", () => {
    for (const heldScopes of [WIDE, ["stella:read", "stella:skills"]]) {
      expect(
        startingScopes({ heldScopes, scopes: WIDE, verified: false }),
      ).toEqual(heldScopes);
    }
  });

  test("a verified app keeps what was left off, and what it was given", () => {
    expect(
      startingScopes({
        heldScopes: ["stella:read"],
        scopes: WIDE,
        verified: true,
      }),
    ).toEqual(["stella:read"]);
    const more = ["stella:read", "stella:matters_write", "stella:admin_write"];
    expect(
      startingScopes({
        heldScopes: ["stella:read", "stella:matters_write"],
        scopes: more,
        verified: true,
      }),
    ).toEqual(more);
  });

  test("holding one change neither carries another one in nor is lost", () => {
    const request = {
      heldScopes: ["stella:read", "stella:matters_write"],
      scopes: ["stella:read", "stella:matters_write", "stella:admin_write"],
      verified: false,
    };
    expect(startingScopes(request)).toEqual(request.heldScopes);
    expect(switchesOf(request)).toEqual([
      {
        group: "change",
        id: "change",
        scopes: ["stella:matters_write"],
        startsOn: true,
      },
      {
        group: "change",
        id: "change_new",
        scopes: ["stella:admin_write"],
        startsOn: false,
      },
    ]);
  });

  test("an unverified app never starts with more than it had", () => {
    const asked = [...WIDE, "stella:admin_write", "stella:templates"];
    const optional = asked.slice(1);
    for (let picked = 0; picked < 2 ** optional.length; picked += 1) {
      const heldScopes = [
        "stella:read",
        // One held set for every number: its digits say what is in it.
        ...optional.filter(
          (_, index) => Math.floor(picked / 2 ** index) % 2 === 1,
        ),
      ];
      expect(
        startingScopes({ heldScopes, scopes: asked, verified: false }),
      ).toEqual(asked.filter((scope) => heldScopes.includes(scope)));
    }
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
