import { describe, expect, test } from "bun:test";

import { getAuth } from "@/api/lib/auth";

// The identity provider returns a SAML response by a cross-site form POST,
// which carries only SameSite=None cookies; the assertion consumer refuses a
// response without the RelayState cookie of the browser that started it.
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
