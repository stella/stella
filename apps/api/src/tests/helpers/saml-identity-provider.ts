import { panic } from "better-result";
import { inflateRawSync } from "node:zlib";
import { SamlLib } from "samlify";

import { createSelfSignedCertificate } from "@/api/tests/helpers/self-signed-certificate";

/**
 * A SAML 2.0 identity provider for sign-in tests: a generated signing key and
 * certificate, and signed `<samlp:Response>` documents built the way Entra ID
 * builds them, so a test can post one to the assertion consumer service.
 */

/** Entra ID's issuer and sign-in URL shapes, for a fixture tenant. */
const TENANT_ID = "00000000-0000-4000-8000-00000000c0de";
export const SAML_IDP_ISSUER = `https://sts.windows.net/${TENANT_ID}/`;
export const SAML_IDP_SIGN_IN_URL = `https://login.microsoftonline.com/${TENANT_ID}/saml2`;

export const NAME_ID_FORMAT = {
  emailAddress: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
  persistent: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
} as const;

/** The claim names Entra ID and AD FS send unless an admin renames them. */
export const ENTRA_DEFAULT_CLAIM = {
  emailAddress:
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  givenName: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
  surname: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname",
  name: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name",
  displayName: "http://schemas.microsoft.com/identity/claims/displayname",
  objectId: "http://schemas.microsoft.com/identity/claims/objectidentifier",
  tenantId: "http://schemas.microsoft.com/identity/claims/tenantid",
} as const;

/** Which element carries the XML signature. */
type SamlSigning = "assertion" | "response" | "both";

export type SamlAssertion = {
  nameId: string;
  nameIdFormat: string;
  attributes: Readonly<Record<string, string>>;
};

export type SamlResponseOptions = {
  /** The AuthnRequest ID the response answers. */
  inResponseTo: string;
  /** The service provider's entity ID, the assertion's audience. */
  audience: string;
  /** The assertion consumer service URL, the response's destination. */
  acsUrl: string;
  signing?: SamlSigning;
  /** Sign with a key whose certificate the provider was not configured with. */
  foreignKey?: boolean;
  /** Seconds since the assertion's validity ended; omitted, it is valid. */
  expiredFor?: number;
};

const toPem = (label: string, der: Uint8Array): string => {
  const body = Buffer.from(der).toString("base64");
  const lines = body.match(/.{1,64}/gu) ?? panic("empty DER");
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
};

const createSigningKey = async () => {
  const { der, privateKey } = await createSelfSignedCertificate({
    commonName: "Microsoft Azure Federated SSO Certificate",
  });
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", privateKey),
  );
  return {
    certificatePem: toPem("CERTIFICATE", der),
    /** The certificate as XML-DSig's `X509Certificate` carries it. */
    certificateBase64: Buffer.from(der).toString("base64"),
    privateKeyPem: toPem("PRIVATE KEY", pkcs8),
  };
};

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const samlId = () => `_${Bun.randomUUIDv7()}`;

const RESPONSE_XPATH = "/*[local-name(.)='Response']";
const ASSERTION_XPATH = `${RESPONSE_XPATH}/*[local-name(.)='Assertion']`;
const RSA_SHA256 = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";

/** The AuthnRequest ID a redirect-binding sign-in URL carries. */
export const authnRequestIdOf = (signInUrl: URL): string => {
  const encoded =
    signInUrl.searchParams.get("SAMLRequest") ??
    panic("the sign-in URL carried no SAMLRequest");
  const xml = inflateRawSync(Buffer.from(encoded, "base64")).toString("utf-8");
  return (
    /<(?:\w+:)?AuthnRequest\b[^>]*\sID="(?<id>[^"]+)"/u.exec(xml)?.groups?.[
      "id"
    ] ?? panic("the AuthnRequest carried no ID")
  );
};

/** A SAML issuer that is not Entra ID's, for the plugin's default mapping. */
export const OTHER_SAML_IDP_ISSUER = "https://idp.example.test/saml2";

/** `issuer` names the identity provider in its responses. */
export const createSamlIdentityProvider = async ({
  issuer = SAML_IDP_ISSUER,
}: { issuer?: string } = {}) => {
  const signing = await createSigningKey();
  const foreign = await createSigningKey();

  const sign = (
    xml: string,
    key: typeof signing,
    target: "assertion" | "response",
  ): string =>
    SamlLib.constructSAMLSignature({
      rawSamlMessage: xml,
      signatureAlgorithm: RSA_SHA256,
      privateKey: key.privateKeyPem,
      signingCert: key.certificateBase64,
      isBase64Output: false,
      ...(target === "assertion"
        ? { referenceTagXPath: ASSERTION_XPATH }
        : { isMessageSigned: true }),
      // Both signatures follow their element's Issuer, as the schema orders them.
      signatureConfig: {
        prefix: "ds",
        location: {
          reference: `${target === "assertion" ? ASSERTION_XPATH : RESPONSE_XPATH}/*[local-name(.)='Issuer']`,
          action: "after",
        },
      },
    });

  /** A base64 `SAMLResponse` form value asserting `assertion`. */
  const respond = (
    assertion: SamlAssertion,
    options: SamlResponseOptions,
  ): string => {
    // Entra ID issues an assertion valid from five minutes before issue to an
    // hour after it.
    const issuedAt =
      options.expiredFor === undefined
        ? Date.now()
        : Date.now() - options.expiredFor * 1000 - 60 * 60_000;
    const notBefore = issuedAt - 5 * 60_000;
    const notOnOrAfter = issuedAt + 60 * 60_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    const assertionId = samlId();
    const attributes = Object.entries(assertion.attributes)
      .map(
        ([name, value]) =>
          `<Attribute Name="${escapeXml(name)}"><AttributeValue>${escapeXml(value)}</AttributeValue></Attribute>`,
      )
      .join("");
    const xml =
      `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="${samlId()}" Version="2.0" IssueInstant="${iso(issuedAt)}" Destination="${escapeXml(options.acsUrl)}" InResponseTo="${escapeXml(options.inResponseTo)}">` +
      `<Issuer xmlns="urn:oasis:names:tc:SAML:2.0:assertion">${escapeXml(issuer)}</Issuer>` +
      `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
      `<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${iso(issuedAt)}" Version="2.0">` +
      `<Issuer>${escapeXml(issuer)}</Issuer>` +
      `<Subject><NameID Format="${assertion.nameIdFormat}">${escapeXml(assertion.nameId)}</NameID>` +
      `<SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><SubjectConfirmationData InResponseTo="${escapeXml(options.inResponseTo)}" NotOnOrAfter="${iso(notOnOrAfter)}" Recipient="${escapeXml(options.acsUrl)}"/></SubjectConfirmation></Subject>` +
      `<Conditions NotBefore="${iso(notBefore)}" NotOnOrAfter="${iso(notOnOrAfter)}"><AudienceRestriction><Audience>${escapeXml(options.audience)}</Audience></AudienceRestriction></Conditions>` +
      `<AttributeStatement>${attributes}</AttributeStatement>` +
      `<AuthnStatement AuthnInstant="${iso(issuedAt)}" SessionIndex="${assertionId}"><AuthnContext><AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</AuthnContextClassRef></AuthnContext></AuthnStatement>` +
      `</Assertion></samlp:Response>`;
    const key = options.foreignKey === true ? foreign : signing;
    const target = options.signing ?? "assertion";
    const assertionSigned =
      target === "response" ? xml : sign(xml, key, "assertion");
    const signed =
      target === "assertion"
        ? assertionSigned
        : sign(assertionSigned, key, "response");
    return Buffer.from(signed, "utf-8").toString("base64");
  };

  return {
    /** The certificate an admin pastes into the provider's settings. */
    certificatePem: signing.certificatePem,
    respond,
  };
};

export type SamlIdentityProvider = Awaited<
  ReturnType<typeof createSamlIdentityProvider>
>;
