import { describe, expect, test } from "bun:test";

import { samlAssertedName } from "@/api/lib/auth/saml-attributes";

describe("samlAssertedName", () => {
  test("reads the guide's attribute names", () => {
    expect(samlAssertedName({ givenName: "Ada", surname: "Lovelace" })).toBe(
      "Ada Lovelace",
    );
  });

  test("reads Entra ID's default claim URIs", () => {
    expect(
      samlAssertedName({
        "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname":
          "Ada",
        "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname":
          "Lovelace",
        "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name":
          "ada@example.test",
      }),
    ).toBe("Ada Lovelace");
  });

  test("prefers given name and surname to the display name", () => {
    expect(
      samlAssertedName({
        displayName: "Countess of Lovelace",
        givenName: [" Ada ", "Augusta"],
      }),
    ).toBe("Ada");
    expect(
      samlAssertedName({
        "http://schemas.microsoft.com/identity/claims/displayname":
          "Ada Lovelace",
        givenName: "  ",
      }),
    ).toBe("Ada Lovelace");
  });

  test("states no name when the assertion states none", () => {
    expect(samlAssertedName({ email: "ada@example.test" })).toBeUndefined();
    expect(samlAssertedName({})).toBeUndefined();
  });
});
