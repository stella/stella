import { describe, expect, test } from "bun:test";

import {
  entraOrganizationTenantId,
  MICROSOFT_CONSUMER_TENANT_ID,
} from "@/api/lib/auth/microsoft-entra-issuer";
import { verifiedIdTokenEmail } from "@/api/lib/auth/sso-id-token-email";

const TENANT_ID = "0a1b2c3d-0000-4000-8000-00000000000e";
const OTHER_TENANT_ID = "00000000-0000-4000-8000-000000000002";
const entraIssuer = (tenant: string) =>
  `https://login.microsoftonline.com/${tenant}/v2.0`;
const ENTRA_ISSUER = entraIssuer(TENANT_ID);
const GENERIC_ISSUER = "https://idp.example.test";
const EMAIL = "Person@Example.test";

/** A token from the configured Entra ID tenant, as Entra sends it. */
const entraClaims = {
  iss: ENTRA_ISSUER,
  tid: TENANT_ID,
  email: EMAIL,
  xms_edov: true,
};

const genericClaims = { iss: GENERIC_ISSUER, email: EMAIL };

const without = (claims: Record<string, unknown>, claim: string) =>
  Object.fromEntries(Object.entries(claims).filter(([key]) => key !== claim));

describe("verifiedIdTokenEmail", () => {
  test.each([
    {
      name: "email_verified true from any provider",
      providerIssuer: GENERIC_ISSUER,
      claims: { ...genericClaims, email_verified: true },
      verified: true,
    },
    {
      name: "email_verified true from Entra ID",
      providerIssuer: ENTRA_ISSUER,
      claims: { ...entraClaims, xms_edov: false, email_verified: true },
      verified: true,
    },
    {
      name: "email_verified false",
      providerIssuer: GENERIC_ISSUER,
      claims: { ...genericClaims, email_verified: false },
      verified: false,
    },
    {
      name: "email_verified absent",
      providerIssuer: GENERIC_ISSUER,
      claims: genericClaims,
      verified: false,
    },
    {
      name: "email_verified as the string true",
      providerIssuer: GENERIC_ISSUER,
      claims: { ...genericClaims, email_verified: "true" },
      verified: false,
    },
    {
      name: "a domain-verified address from the configured Entra ID tenant",
      providerIssuer: ENTRA_ISSUER,
      claims: entraClaims,
      verified: true,
    },
    {
      name: "an Entra ID token without xms_edov",
      providerIssuer: ENTRA_ISSUER,
      claims: without(entraClaims, "xms_edov"),
      verified: false,
    },
    {
      name: "an Entra ID token with xms_edov false",
      providerIssuer: ENTRA_ISSUER,
      claims: { ...entraClaims, xms_edov: false },
      verified: false,
    },
    {
      name: "xms_edov as the string true",
      providerIssuer: ENTRA_ISSUER,
      claims: { ...entraClaims, xms_edov: "true" },
      verified: false,
    },
    {
      name: "xms_edov beside email_verified false",
      providerIssuer: ENTRA_ISSUER,
      claims: { ...entraClaims, email_verified: false },
      verified: false,
    },
    {
      name: "an Entra ID token without email",
      providerIssuer: ENTRA_ISSUER,
      claims: without(entraClaims, "email"),
      verified: false,
    },
    {
      name: "a multi-tenant provider issuer",
      providerIssuer: entraIssuer("{tenantid}"),
      claims: entraClaims,
      verified: false,
    },
    ...["common", "organizations", "consumers"].map((authority) => ({
      name: `the ${authority} authority as provider issuer`,
      providerIssuer: entraIssuer(authority),
      claims: { ...entraClaims, iss: entraIssuer(authority) },
      verified: false,
    })),
    {
      name: "the personal-account tenant",
      providerIssuer: entraIssuer(MICROSOFT_CONSUMER_TENANT_ID),
      claims: {
        ...entraClaims,
        iss: entraIssuer(MICROSOFT_CONSUMER_TENANT_ID),
        tid: MICROSOFT_CONSUMER_TENANT_ID,
      },
      verified: false,
    },
    {
      name: "a tid other than the issuer's tenant",
      providerIssuer: ENTRA_ISSUER,
      claims: { ...entraClaims, tid: OTHER_TENANT_ID },
      verified: false,
    },
    {
      name: "a token without tid",
      providerIssuer: ENTRA_ISSUER,
      claims: without(entraClaims, "tid"),
      verified: false,
    },
    {
      name: "a token from another tenant than the provider's",
      providerIssuer: ENTRA_ISSUER,
      claims: {
        ...entraClaims,
        iss: entraIssuer(OTHER_TENANT_ID),
        tid: OTHER_TENANT_ID,
      },
      verified: false,
    },
    {
      name: "a v1.0 issuer for the same tenant",
      providerIssuer: `https://sts.windows.net/${TENANT_ID}/`,
      claims: { ...entraClaims, iss: `https://sts.windows.net/${TENANT_ID}/` },
      verified: false,
    },
    {
      name: "an Entra ID issuer with a trailing slash",
      providerIssuer: `${ENTRA_ISSUER}/`,
      claims: { ...entraClaims, iss: `${ENTRA_ISSUER}/` },
      verified: false,
    },
    {
      name: "an uppercase tenant id",
      providerIssuer: entraIssuer(TENANT_ID.toUpperCase()),
      claims: {
        ...entraClaims,
        iss: entraIssuer(TENANT_ID.toUpperCase()),
        tid: TENANT_ID.toUpperCase(),
      },
      verified: false,
    },
    {
      name: "a non-Entra issuer sending Entra claims",
      providerIssuer: GENERIC_ISSUER,
      claims: { ...entraClaims, iss: GENERIC_ISSUER },
      verified: false,
    },
    {
      name: "a non-Entra provider whose token claims an Entra issuer",
      providerIssuer: GENERIC_ISSUER,
      claims: entraClaims,
      verified: false,
    },
  ] satisfies {
    name: string;
    providerIssuer: string;
    claims: Record<string, unknown>;
    verified: boolean;
  }[])("$name", ({ providerIssuer, claims, verified }) => {
    expect(verifiedIdTokenEmail(claims, providerIssuer)).toBe(
      verified ? "person@example.test" : undefined,
    );
  });
});

describe("entraOrganizationTenantId", () => {
  test("names the tenant of a single-tenant v2.0 issuer only", () => {
    expect(entraOrganizationTenantId(ENTRA_ISSUER)).toBe(TENANT_ID);
    for (const issuer of [
      entraIssuer("common"),
      entraIssuer("{tenantid}"),
      entraIssuer(MICROSOFT_CONSUMER_TENANT_ID),
      `${ENTRA_ISSUER}/`,
      `http://login.microsoftonline.com/${TENANT_ID}/v2.0`,
      `https://login.microsoftonline.com.example.test/${TENANT_ID}/v2.0`,
      `https://login.microsoftonline.com/${TENANT_ID}/v2.0/extra`,
      GENERIC_ISSUER,
    ]) {
      expect(entraOrganizationTenantId(issuer)).toBeUndefined();
    }
  });
});
