import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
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

/** A seat limit as typed: none (blank), a number the API accepts, or neither. */
export type SeatLimitInput =
  { valid: true; seatLimit: number | null } | { valid: false };

/**
 * The seat limit a typed value stands for. Blank means no limit; anything
 * else must be a whole number from 1 to the API's maximum.
 */
export const parseSeatLimitInput = (
  raw: string,
  max: number,
): SeatLimitInput => {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { valid: true, seatLimit: null };
  }
  const seatLimit = parseIntegerToken(trimmed, { sign: "unsigned" }).unwrapOr(
    null,
  );
  return seatLimit !== null && seatLimit >= 1 && seatLimit <= max
    ? { valid: true, seatLimit }
    : { valid: false };
};

/**
 * The verified domains a new connection covers. A sole verified domain is
 * shown without a checkbox, so it is always covered, whatever was ticked
 * while other domains were listed.
 */
export const coveredSsoDomains = (
  verifiedDomains: readonly string[],
  selected: ReadonlySet<string>,
): string[] =>
  verifiedDomains.length === 1
    ? [...verifiedDomains]
    : verifiedDomains.filter((domain) => selected.has(domain));

/** The identity provider's SAML values a connection is saved with. */
export type SamlIdpDetails = {
  issuer: string;
  entryPoint: string;
  cert: string;
};

export const EMPTY_SAML_IDP_DETAILS: SamlIdpDetails = {
  issuer: "",
  entryPoint: "",
  cert: "",
};

export const isCompleteSamlIdpDetails = (details: SamlIdpDetails): boolean =>
  details.issuer.trim() !== "" &&
  details.entryPoint.trim() !== "" &&
  details.cert.trim() !== "";

/**
 * The SAML connect step's identity provider values and the metadata import
 * that may replace them. Each import carries its own token; only the import
 * still current (no later import, no edit since it started) may write.
 */
export type SamlMetadataDraft = {
  details: SamlIdpDetails;
  /** Whether `details` are exactly what the last import parsed. */
  imported: boolean;
  /** The import in flight whose result still applies. */
  importing: symbol | null;
  /**
   * A replacement import failed while complete details were in place; they
   * are saved again only once the administrator keeps them or edits them.
   */
  replaceFailed: boolean;
};

export const INITIAL_SAML_METADATA_DRAFT: SamlMetadataDraft = {
  details: EMPTY_SAML_IDP_DETAILS,
  imported: false,
  importing: null,
  replaceFailed: false,
};

export type SamlMetadataDraftEvent =
  | { type: "importStarted"; token: symbol }
  | { type: "importSucceeded"; token: symbol; details: SamlIdpDetails }
  | { type: "importFailed"; token: symbol }
  | { type: "edited"; patch: Partial<SamlIdpDetails> }
  | { type: "keptPrevious" };

/** Whether an import's result still belongs in the draft. */
export const samlImportApplies = (
  draft: SamlMetadataDraft,
  token: symbol,
): boolean => draft.importing === token;

export const samlMetadataDraftReducer = (
  draft: SamlMetadataDraft,
  event: SamlMetadataDraftEvent,
): SamlMetadataDraft => {
  switch (event.type) {
    case "importStarted":
      return { ...draft, importing: event.token, replaceFailed: false };
    case "importSucceeded":
      return samlImportApplies(draft, event.token)
        ? {
            details: event.details,
            imported: true,
            importing: null,
            replaceFailed: false,
          }
        : draft;
    case "importFailed":
      return samlImportApplies(draft, event.token)
        ? {
            ...draft,
            importing: null,
            replaceFailed: isCompleteSamlIdpDetails(draft.details),
          }
        : draft;
    case "edited":
      return {
        details: { ...draft.details, ...event.patch },
        imported: false,
        importing: null,
        replaceFailed: false,
      };
    case "keptPrevious":
      return { ...draft, replaceFailed: false };
    default:
      event satisfies never;
      return panic("Unhandled SAML metadata draft event");
  }
};

/** What an OIDC discovery test ran against. */
export type OidcDiscoveryTarget = {
  issuer: string;
  /** Blank when the issuer's well-known address is used. */
  discoveryEndpoint: string;
};

export const oidcDiscoveryTarget = (
  issuer: string,
  discoveryEndpoint: string,
): OidcDiscoveryTarget => ({
  issuer: issuer.trim(),
  discoveryEndpoint: discoveryEndpoint.trim(),
});

/** Whether a discovery test covers the issuer and endpoint in the form. */
export const sameOidcDiscoveryTarget = (
  tested: OidcDiscoveryTarget,
  current: OidcDiscoveryTarget,
): boolean =>
  tested.issuer === current.issuer &&
  tested.discoveryEndpoint === current.discoveryEndpoint;

type ProviderPickerViewParams<Generic> = {
  /** The named providers the query matches. */
  namedMatches: number;
  /** The generic guides the query matches. */
  genericMatches: readonly Generic[];
  /** Every generic guide. */
  generic: readonly Generic[];
};

/**
 * What the provider picker lists for a query. When nothing matches, one
 * line says so and every generic guide stays as the way forward.
 */
export const providerPickerView = <Generic>({
  generic,
  genericMatches,
  namedMatches,
}: ProviderPickerViewParams<Generic>): {
  generic: readonly Generic[];
  noMatch: boolean;
} => {
  const noMatch = namedMatches === 0 && genericMatches.length === 0;
  return { generic: noMatch ? generic : genericMatches, noMatch };
};

/**
 * Whether the guide's rail marks a step done: only the connect step, once
 * the connection is saved. The other steps happen at the identity provider,
 * where stella cannot see them.
 */
export const guideStepConfirmed = (
  kind: SsoSetupKind,
  index: number,
  connected: boolean,
): boolean =>
  connected && SSO_GUIDE_STEPS[kind][index] === SSO_GUIDE_STEP.connect;

type ProviderRef = { providerId: string; protocol: SsoProtocol };

/** The provider a guide's URL names, read against the saved providers. */
export type GuideConnection<Provider extends ProviderRef> =
  /** Saved, with the guide's protocol. */
  | { type: "saved"; provider: Provider }
  /** Not saved yet: a SAML draft id, or no id before an OIDC save. */
  | { type: "unsaved"; providerId: string | undefined }
  /** A provider of the other protocol; its values do not fit this guide. */
  | { type: "mismatch" }
  /**
   * A SAML guide without an id in its URL: it needs a draft id there before
   * a step shows URLs built from it, so a reload shows the same values.
   */
  | { type: "needsDraft" };

/** The provider id a resolved connection carries, if it carries one. */
export const guideConnectionId = (
  connection: GuideConnection<ProviderRef>,
): string | undefined => {
  switch (connection.type) {
    case "saved":
      return connection.provider.providerId;
    case "unsaved":
      return connection.providerId;
    case "mismatch":
    case "needsDraft":
      return undefined;
    default:
      connection satisfies never;
      return panic("Unhandled SSO guide connection");
  }
};

export const resolveGuideConnection = <Provider extends ProviderRef>({
  connectionId,
  kind,
  providers,
}: {
  kind: SsoSetupKind;
  connectionId: string | undefined;
  providers: readonly Provider[];
}): GuideConnection<Provider> => {
  if (connectionId === undefined && SSO_SETUP_PROTOCOL[kind] === "saml") {
    return { type: "needsDraft" };
  }
  const provider =
    connectionId === undefined
      ? undefined
      : providers.find((entry) => entry.providerId === connectionId);
  if (provider === undefined) {
    return { type: "unsaved", providerId: connectionId };
  }
  return provider.protocol === SSO_SETUP_PROTOCOL[kind]
    ? { type: "saved", provider }
    : { type: "mismatch" };
};

/**
 * What a guide does once its connection saved and the settings reloaded:
 * advance when the administrator is still on the step that saved; keep the
 * saved id in the URL when they moved to another step of the same guide;
 * nothing once they left the guide.
 */
export const afterGuideSave = ({
  current,
  kind,
  savedAt,
}: {
  kind: SsoSetupKind;
  /** The 0-based step that saved. */
  savedAt: number;
  /** The guide and 1-based step the URL names now. */
  current: { setup: string | undefined; step: number | undefined };
}): "advance" | "keepConnection" | "none" => {
  if (current.setup !== kind) {
    return "none";
  }
  const at = resolveGuideStep({
    kind,
    requested: current.step,
    connected: false,
  });
  return at === savedAt ? "advance" : "keepConnection";
};
