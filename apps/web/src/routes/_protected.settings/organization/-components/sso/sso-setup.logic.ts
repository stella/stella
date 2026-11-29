import type { SsoProtocol } from "@stll/api-contract/sso";

import type { SsoSetupKind } from "@/routes/_protected.settings/-organization.sso-search.logic";

/*
 * The organization SSO setup guide's rules, without React: which steps each
 * provider's guide has, which step may open, which logo a connected provider
 * shows, and the service-provider values a SAML guide hands the identity
 * provider before the provider exists in stella.
 */

/** One screen of a provider's setup guide. */
export const SSO_GUIDE_STEP = {
  /** Create the application at the identity provider. */
  createApp: "createApp",
  /** Download the identity provider's metadata file (Google). */
  downloadMetadata: "downloadMetadata",
  /** Copy stella's service-provider values into the identity provider. */
  spValues: "spValues",
  /** Map the attributes stella reads. */
  attributes: "attributes",
  /** Assign the users who may sign in. */
  assign: "assign",
  /** Give stella the identity provider's details; saves the connection. */
  connect: "connect",
  /** Add stella's redirect URI to the identity provider (OIDC). */
  redirect: "redirect",
  /** Sign in through the new connection. */
  test: "test",
} as const;

export type SsoGuideStep = (typeof SSO_GUIDE_STEP)[keyof typeof SSO_GUIDE_STEP];

const SAML_GUIDE = [
  SSO_GUIDE_STEP.createApp,
  SSO_GUIDE_STEP.spValues,
  SSO_GUIDE_STEP.attributes,
  SSO_GUIDE_STEP.assign,
  SSO_GUIDE_STEP.connect,
  SSO_GUIDE_STEP.test,
] as const;

/**
 * Each guide's steps in order. Google shows its metadata before the service
 * provider form, so its guide fetches the file first and uploads it later;
 * an OIDC provider gets its redirect URI only once stella has saved it.
 */
export const SSO_GUIDE_STEPS = {
  entra: SAML_GUIDE,
  google: [
    SSO_GUIDE_STEP.createApp,
    SSO_GUIDE_STEP.downloadMetadata,
    SSO_GUIDE_STEP.spValues,
    SSO_GUIDE_STEP.attributes,
    SSO_GUIDE_STEP.assign,
    SSO_GUIDE_STEP.connect,
    SSO_GUIDE_STEP.test,
  ],
  okta: SAML_GUIDE,
  saml: SAML_GUIDE,
  oidc: [
    SSO_GUIDE_STEP.createApp,
    SSO_GUIDE_STEP.connect,
    SSO_GUIDE_STEP.redirect,
    SSO_GUIDE_STEP.test,
  ],
} as const satisfies Record<SsoSetupKind, readonly SsoGuideStep[]>;

export const SSO_SETUP_PROTOCOL = {
  entra: "saml",
  google: "saml",
  okta: "saml",
  saml: "saml",
  oidc: "oidc",
} as const satisfies Record<SsoSetupKind, SsoProtocol>;

type ResolveGuideStepParams = {
  kind: SsoSetupKind;
  /** The URL's 1-based step, when it names one. */
  requested: number | undefined;
  /** Whether the provider the guide works with exists in stella. */
  connected: boolean;
};

/**
 * The 0-based step a guide opens on: the requested one inside the guide,
 * and never past the connect step while the connection does not exist (its
 * later steps read the saved provider).
 */
export const resolveGuideStep = ({
  connected,
  kind,
  requested,
}: ResolveGuideStepParams): number => {
  const steps: readonly SsoGuideStep[] = SSO_GUIDE_STEPS[kind];
  const last = connected
    ? steps.length - 1
    : steps.indexOf(SSO_GUIDE_STEP.connect);
  const wanted = (requested ?? 1) - 1;
  return Math.min(Math.max(wanted, 0), last);
};

/** Whether a step needs the saved connection to show anything. */
export const stepNeedsConnection = (
  kind: SsoSetupKind,
  index: number,
): boolean => {
  const steps: readonly SsoGuideStep[] = SSO_GUIDE_STEPS[kind];
  return index > steps.indexOf(SSO_GUIDE_STEP.connect);
};

/** The identity providers whose real logo stella ships. */
export const SSO_BRAND = {
  microsoft: "microsoft",
  google: "google",
  okta: "okta",
} as const;
export type SsoBrand = (typeof SSO_BRAND)[keyof typeof SSO_BRAND];

const MICROSOFT_ISSUER_HOST =
  /^(?:sts\.windows\.net|login\.microsoftonline\.com)$/u;
const GOOGLE_ISSUER_HOST = /^accounts\.google\.com$/u;
/** Okta's SAML issuer host and its OIDC org hosts (also preview and EMEA). */
const OKTA_ISSUER_HOST = /(?:^|\.)(?:okta|oktapreview|okta-emea)\.com$/u;

/**
 * The identity provider an issuer belongs to, read from the issuer's host:
 * Microsoft (`sts.windows.net`, `login.microsoftonline.com`), Google
 * (`accounts.google.com`) or Okta (`www.okta.com` for SAML, an org's
 * `*.okta.com` for OIDC). Any other issuer has no logo.
 */
export const identifySsoBrand = (issuer: string): SsoBrand | null => {
  const host = URL.parse(issuer)?.hostname.toLowerCase();
  if (host === undefined) {
    return null;
  }
  if (MICROSOFT_ISSUER_HOST.test(host)) {
    return SSO_BRAND.microsoft;
  }
  if (GOOGLE_ISSUER_HOST.test(host)) {
    return SSO_BRAND.google;
  }
  if (OKTA_ISSUER_HOST.test(host)) {
    return SSO_BRAND.okta;
  }
  return null;
};

/** Random bytes in a draft id's suffix. */
export const DRAFT_ID_BYTES = 6;

/**
 * A SAML provider id for a guide that has not saved its provider yet. The
 * identity provider is configured with URLs built from it, and the provider
 * is then saved under it, so both sides agree. `randomBytes` fills a buffer
 * (the browser's `crypto.getRandomValues`).
 */
export const draftSamlProviderId = (
  randomBytes: (buffer: Uint8Array) => Uint8Array,
): string => {
  const bytes = randomBytes(new Uint8Array(DRAFT_ID_BYTES));
  const suffix = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `sso_saml_${suffix}`;
};

/** Where Better Auth serves its endpoints, on the auth origin. */
const AUTH_ENDPOINT_PATH = "api/auth/";

const authEndpointBase = (authOrigin: string): URL =>
  new URL(
    AUTH_ENDPOINT_PATH,
    authOrigin.endsWith("/") ? authOrigin : `${authOrigin}/`,
  );

type SamlServiceProviderUrlsParams = {
  /** The origin Better Auth answers on. */
  authOrigin: string;
  /** The web app's public origin, which serves the sign-in page. */
  appOrigin: string;
  providerId: string;
};

/** The service-provider values an identity provider is configured with. */
export type SamlServiceProviderUrls = {
  /** The SP Entity ID, which is also its metadata URL. */
  entityId: string;
  /** The Assertion Consumer Service URL. */
  acsUrl: string;
  /** The page that starts a sign-in through this provider. */
  launchUrl: string;
};

/**
 * The values the API reports for a saved SAML provider (`acsUrl`,
 * `spMetadataUrl`, `launchUrl`), built for a provider id that is not saved
 * yet.
 */
export const samlServiceProviderUrls = ({
  appOrigin,
  authOrigin,
  providerId,
}: SamlServiceProviderUrlsParams): SamlServiceProviderUrls => {
  const authBase = authEndpointBase(authOrigin);
  const entityId = new URL("sso/saml2/sp/metadata", authBase);
  entityId.searchParams.set("providerId", providerId);
  const launchUrl = new URL("/auth", appOrigin);
  launchUrl.searchParams.set("sso", providerId);
  return {
    entityId: entityId.toString(),
    acsUrl: new URL(
      `sso/saml2/sp/acs/${encodeURIComponent(providerId)}`,
      authBase,
    ).toString(),
    launchUrl: launchUrl.toString(),
  };
};

/** The SCIM 2.0 endpoint identity providers provision members through. */
export const scimBaseUrl = (authOrigin: string): string =>
  new URL("scim/v2", authEndpointBase(authOrigin)).toString();
