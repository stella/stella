import { describe, expect, test } from "bun:test";

import {
  classifyOAuthDestination,
  oauthReturnAddresses,
} from "@/components/oauth-consent/oauth-destination.logic";
import type { OAuthConsentInfo } from "@/lib/oauth-provider";

const info = (redirectTargets: string[]): OAuthConsentInfo => ({
  client: { type: "verified_unbranded", name: "Example app" },
  redirectTargets,
  clientIdHost: null,
  aiClientAccess: "allowed",
  heldScopes: [],
});

describe("the address an app returns to", () => {
  test.each([
    ["myapp://callback/done", "myapp://callback"],
    ["com.example.app:/done", "com.example.app:"],
    ["https://app.example/callback", "app.example"],
  ])("%s is named as %s, without the other registered ones", (uri, named) => {
    const registered = info(["app.example", "myapp://callback"]);
    expect(oauthReturnAddresses(registered, uri)).toEqual([named]);
  });

  test("the registered ones stand in when the request names none", () => {
    expect(oauthReturnAddresses(info(["app.example"]), null)).toEqual([
      "app.example",
    ]);
  });
});

describe("OAuth destination classification", () => {
  test("uses the selected redirect when registered hosts mix local and hosted destinations", () => {
    const consentInfo = info(["localhost:3000", "app.example"]);

    expect(
      classifyOAuthDestination(consentInfo, "http://localhost:3000/callback"),
    ).toBe("loopback");
    expect(
      classifyOAuthDestination(consentInfo, "https://app.example/callback"),
    ).toBe("hosted");
  });

  test("a scheme of its own belongs to an installed app, and only alone", () => {
    const hosted = info(["app.example"]);
    for (const uri of ["myapp://callback/done", "com.example.app:/done"]) {
      expect(classifyOAuthDestination(hosted, uri)).toBe("app");
    }
    const registered = info(["myapp://callback", "com.example.app:"]);
    expect(classifyOAuthDestination(registered, null)).toBe("app");
    expect(
      classifyOAuthDestination(info(["myapp://callback", "app.example"]), null),
    ).toBe("hosted");
  });

  test.each([
    "http://localhost:3000/callback",
    "http://127.0.0.1:5000/callback",
    "http://127.12.34.56:5000/callback",
    "http://[::1]:8080/callback",
  ])("accepts loopback redirect %s", (redirectUri) => {
    expect(classifyOAuthDestination(info(["app.example"]), redirectUri)).toBe(
      "loopback",
    );
  });

  test.each([
    "http://localhost.evil/callback",
    "http://127.evil/callback",
    "not a URL",
    "http://127.0.0.999/callback",
    "",
  ])(
    "does not treat invalid or deceptive redirect %s as loopback",
    (redirectUri) => {
      expect(
        classifyOAuthDestination(info(["localhost:3000"]), redirectUri),
      ).toBe("hosted");
    },
  );
});
