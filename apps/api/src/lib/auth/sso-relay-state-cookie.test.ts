import { describe, expect, test } from "bun:test";

import { getAuth } from "@/api/lib/auth";

// The SAML RelayState cookie travels with the identity provider's form post
// to the assertion consumer.
describe("SAML RelayState cookie", () => {
  test("is issued SameSite=None, Secure and HttpOnly", async () => {
    const context = await getAuth().$context;
    expect(context.createAuthCookie("relay_state").attributes).toMatchObject({
      sameSite: "none",
      secure: true,
      httpOnly: true,
    });
  });

  test("leaves the session and OAuth state cookies SameSite=Lax", async () => {
    const context = await getAuth().$context;
    for (const cookie of ["session_token", "state", "oauth_state"]) {
      expect(context.createAuthCookie(cookie).attributes.sameSite).toBe("lax");
    }
  });
});
