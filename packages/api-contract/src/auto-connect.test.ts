import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  addAutoConnectIssuerBodySchema,
  canonicalAutoConnectIssuer,
  isAutoConnectIssuer,
} from "./auto-connect";

const ISSUER = "https://identity.anthropic.com/issuers/org_01JZ8K2M4N";

describe("an issuer URL an organization may trust", () => {
  test.each([[ISSUER], [`${ISSUER}/`], [`  ${ISSUER}\n`]])(
    "reads %j as the issuer Claude signs with",
    (raw) => {
      expect(canonicalAutoConnectIssuer(raw)).toBe(ISSUER);
    },
  );

  test.each([
    ["http://identity.anthropic.com/issuers/org_01JZ8K2M4N"],
    ["https://identity.anthropic.com"],
    ["https://identity.anthropic.com/"],
    ["https://identity.anthropic.com/issuers/"],
    ["https://identity.anthropic.com/other/org_01JZ8K2M4N"],
    ["https://identity.anthropic.com/issuers/org_01JZ8K2M4N/keys"],
    ["https://identity.anthropic.com:8443/issuers/org_01JZ8K2M4N"],
    ["https://user@identity.anthropic.com/issuers/org_01JZ8K2M4N"],
    ["https://identity.anthropic.com/issuers/org_01JZ8K2M4N?tenant=1"],
    ["https://identity.anthropic.com/issuers/org_01JZ8K2M4N#key"],
    ["https://IDENTITY.anthropic.com/issuers/org_01JZ8K2M4N"],
    ["https://identity.anthropic.com.harbrook.example/issuers/org_01"],
    ["https://identity.harbrook.example/issuers/org_01JZ8K2M4N"],
    ["https://identity.anthropic.com/issuers/org%2F01"],
    [`https://identity.anthropic.com/issuers/${"a".repeat(129)}`],
    [`${ISSUER}//`],
    ["not a url"],
  ])("refuses %j", (raw) => {
    expect(canonicalAutoConnectIssuer(raw)).toBeNull();
  });

  test("the canonical form is a fixed point", () => {
    expect(isAutoConnectIssuer(ISSUER)).toBe(true);
    expect(isAutoConnectIssuer(`${ISSUER}/`)).toBe(false);
  });

  test("the settings input stores the canonical form and names the fix", () => {
    expect(
      v.parse(addAutoConnectIssuerBodySchema, { issuer: `${ISSUER}/` }),
    ).toEqual({ issuer: ISSUER });
    const refused = v.safeParse(addAutoConnectIssuerBodySchema, {
      issuer: "https://identity.harbrook.example/issuers/org_01",
    });
    expect(refused.success).toBe(false);
    expect(refused.issues?.at(0)?.message).toContain(
      "https://identity.anthropic.com/issuers/",
    );
  });
});
