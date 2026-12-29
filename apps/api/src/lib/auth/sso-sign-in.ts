import type { BetterAuthOptions, BetterAuthPlugin } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import {
  defineRequestState,
  getCurrentAdapter,
  tryGetCurrentAuthEndpointContext,
} from "@better-auth/core/context";
import { APIError } from "@better-auth/core/error";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import type {
  SSOOptions,
  SSOUserResolution,
  SSOUserResolutionContext,
  SSOUserResolutionInput,
} from "@better-auth/sso";
import { sso } from "@better-auth/sso";
import { getSessionFromCtx } from "better-auth/api";
import { panic, Result } from "better-result";
import { Extractor } from "samlify";
import * as v from "valibot";

import {
  SSO_PROVIDER_START_FIELD,
  SSO_PROVIDER_START_REFUSED_CODE,
  ssoLaunchUrl,
  ssoProviderStartUrl,
} from "@stll/api-contract/sso";

import { SSO_PROVIDER_ID_PATTERN } from "@/api/db/auth-schema";
import { env } from "@/api/env";
import { rememberProviderProof } from "@/api/lib/auth/address-proof";
import { requireAuthAdapterTransaction } from "@/api/lib/auth/auth-adapter-transaction";
import type { DatabaseHookContext } from "@/api/lib/auth/database-hook-context";
import { classifyEntraIssuer } from "@/api/lib/auth/microsoft-identity";
import { grantsProfileRead } from "@/api/lib/auth/microsoft365/capabilities";
import { isSessionCreatingAuthPath } from "@/api/lib/auth/session-path-classification";
import type { SafeId } from "@/api/lib/branded-types";
import { isOrganizationVerifiedDomain } from "@/api/lib/db/sso-management";
import { parseSsoOidcConfig } from "@/api/lib/db/sso-provider-config";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import type { NormalizedEmail } from "@/api/lib/email/normalized-email";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Organization single sign-on (OIDC and SAML) through `@better-auth/sso`.
 * Only the sign-in, the provider-specific OIDC callback, the SAML assertion
 * consumer and the SAML service-provider metadata are mounted: provider
 * management, the shared callback and single logout are not, so a provider
 * row can only come from server code and every SSO session comes back
 * through an endpoint that names its provider.
 */

/** The sign-in endpoint; it takes a provider id and nothing that searches. */
const SSO_SIGN_IN_PATH = "/sign-in/sso";
const SSO_CALLBACK_PATH_PREFIX = "/sso/callback/";
const SSO_SAML_ACS_PATH_PREFIX = "/sso/saml2/sp/acs/";

const SSO_PROVIDER_ID = new RegExp(SSO_PROVIDER_ID_PATTERN, "u");

/** Whether `providerId` names an SSO provider rather than a social one. */
const isSsoProviderId = (providerId: string): boolean =>
  SSO_PROVIDER_ID.test(providerId);

type SsoEndpoint = { path?: string | undefined; params?: unknown };

/**
 * The provider whose callback the endpoint is. A request carries the
 * provider in its path (`/sso/callback/sso_acme`), a server call in its
 * params; any other endpoint answers undefined.
 */
export const ssoCallbackProviderId = (
  ctx: SsoEndpoint | null | undefined,
): string | undefined => {
  const path = ctx?.path;
  if (path === undefined) {
    return undefined;
  }
  let prefix: string | undefined;
  if (path.startsWith(SSO_CALLBACK_PATH_PREFIX)) {
    prefix = SSO_CALLBACK_PATH_PREFIX;
  } else if (path.startsWith(SSO_SAML_ACS_PATH_PREFIX)) {
    prefix = SSO_SAML_ACS_PATH_PREFIX;
  }
  if (prefix === undefined) {
    return undefined;
  }
  const fromPath = path.slice(prefix.length);
  const fromParams = isRecord(ctx?.params)
    ? ctx.params["providerId"]
    : undefined;
  const providerId = fromPath === ":providerId" ? fromParams : fromPath;
  return typeof providerId === "string" && providerId !== ""
    ? providerId
    : panic(`SSO callback without a provider: ${path}`);
};

/** Why an SSO sign-in was refused; the callback redirects with this code. */
const SSO_REJECTION_CODE = {
  unavailable: "sso_unavailable",
  protocolUnavailable: "sso_protocol_unavailable",
  emailUnverified: "sso_email_unverified",
  emailDomainNotAllowed: "sso_email_domain_not_allowed",
  accountLinkUnavailable: "sso_account_link_unavailable",
  providerReplaced: "sso_provider_replaced",
  nonceMismatch: "sso_nonce_mismatch",
  browserMismatch: "sso_browser_mismatch",
} as const;

/**
 * The one error code an SSO failure carries back to the browser whenever it
 * is not one of the refusals above: identity provider, token and state
 * failures alike, so the return URL never repeats what a provider said.
 */
const SSO_SIGN_IN_FAILED = "sso_sign_in_failed";

const PUBLIC_SSO_ERRORS: ReadonlySet<string> = new Set([
  ...Object.values(SSO_REJECTION_CODE),
  SSO_SIGN_IN_FAILED,
]);

/** The public error for a failure code the callback produced. */
const publicSsoError = (code: string): string =>
  PUBLIC_SSO_ERRORS.has(code) ? code : SSO_SIGN_IN_FAILED;

const NONCE_SCOPE = "stella:sso-nonce:v1:";

/**
 * The nonce an authorization request carries, derived from its state with
 * the auth secret, so the callback can recompute it without storing it. The
 * state itself is bound to the browser that started the sign-in.
 */
const stateNonce = (secret: string, state: string): string =>
  new Bun.CryptoHasher("sha256", secret)
    .update(`${NONCE_SCOPE}${state}`)
    .digest()
    .toBase64({ alphabet: "base64url", omitPadding: true });

/** Whether the verified ID token's nonce is the one the request's state names. */
const carriesStateNonce = (claims: Record<string, unknown>): boolean => {
  const endpoint = tryGetCurrentAuthEndpointContext();
  const query: unknown = endpoint?.query;
  const state = isRecord(query) ? query["state"] : undefined;
  if (endpoint === undefined || typeof state !== "string" || state === "") {
    return false;
  }
  const nonce = claims["nonce"];
  return (
    typeof nonce === "string" &&
    nonce === stateNonce(endpoint.context.secret, state)
  );
};

const reject = (
  code: (typeof SSO_REJECTION_CODE)[keyof typeof SSO_REJECTION_CODE],
): SSOUserResolution => ({ action: "reject", code });

type AuthenticatedProvider = {
  providerId: string;
  recordId: string;
  photoSource: "entra" | "none";
};

/**
 * The provider row this request's sign-in was verified against, set by the
 * user resolution inside the callback's transaction and read when the
 * session is created later in the same request.
 */
const authenticatedProvider = defineRequestState<
  AuthenticatedProvider | undefined
>(() => undefined);

/**
 * The provider row this request's callback verified for `providerId`; a
 * write the callback did not verify is refused.
 */
const verifiedProvider = async (providerId: unknown) => {
  const verified = await authenticatedProvider.get();
  if (verified === undefined || verified.providerId !== providerId) {
    throw new APIError("UNAUTHORIZED", {
      message: "The SSO sign-in could not be verified.",
    });
  }
  return verified;
};

/**
 * Whether this request's SSO user resolution admitted a sign-in through
 * `providerId`: only an address the provider verified is admitted.
 */
export const isResolvedSsoSignIn = async (
  providerId: string | undefined,
): Promise<boolean> => {
  const verified = await authenticatedProvider.get();
  return verified !== undefined && verified.providerId === providerId;
};

/** The domains, comma-separated in the provider row, the provider signs in for. */
const providerDomains = (domainList: string): ReadonlySet<string> =>
  new Set(
    domainList
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry !== ""),
  );

/**
 * Decides who an SSO sign-in is. An identity already bound to this provider
 * (provider id and subject) signs in as its account. Otherwise it may only
 * create a new account: never link one that exists, and only for an address
 * the provider verified, in one of the provider's domains that its
 * organization holds as verified when the callback's transaction reads it.
 */
const resolveSsoUser = async (
  input: SSOUserResolutionInput,
  { database }: SSOUserResolutionContext,
): Promise<SSOUserResolution> => {
  const { source } = input.providerReference;
  if (source.type !== "persisted") {
    return reject(SSO_REJECTION_CODE.unavailable);
  }
  let email: NormalizedEmail | undefined;
  switch (input.protocol) {
    case "oidc": {
      // The plugin reads the address's verification from the provider's
      // verified ID token (no user-info endpoint is stored), through the
      // claim the provider's mapping names: `email_verified`, or `xms_edov`
      // for an Entra ID tenant.
      if (!input.providerUser.emailVerified) {
        return reject(SSO_REJECTION_CODE.emailUnverified);
      }
      email = normalizeEmail(input.providerUser.email);
      if (!carriesStateNonce(input.verifiedIdTokenClaims)) {
        return reject(SSO_REJECTION_CODE.nonceMismatch);
      }
      break;
    }
    case "saml": {
      // SAML assertions are signature-verified, timestamp-checked, and
      // InResponseTo-validated by the plugin before reaching resolveUser.
      const rawEmail = input.providerUser.email;
      email =
        typeof rawEmail === "string" && rawEmail.includes("@")
          ? normalizeEmail(rawEmail)
          : undefined;
      if (email === undefined) {
        return reject(SSO_REJECTION_CODE.emailUnverified);
      }
      break;
    }
  }

  const bound = await database.findOne<{
    id: string;
    ssoProviderId: string | null;
  }>({
    model: "account",
    where: [
      { field: "providerId", value: input.providerId },
      { field: "accountId", value: input.accountKey.accountId },
    ],
    select: ["id", "ssoProviderId"],
  });
  // An identity belongs to the provider generation that created it: a later
  // row reusing the provider id (another issuer, another organization) does
  // not inherit it.
  if (bound !== null && bound.ssoProviderId !== source.recordId) {
    return reject(SSO_REJECTION_CODE.providerReplaced);
  }
  let photoSource: AuthenticatedProvider["photoSource"] = "none";
  if (bound === null) {
    const provider = await database.findOne<{
      organizationId: string | null;
      domain: string;
      oidcConfig: string | null;
    }>({
      model: "ssoProvider",
      where: [
        { field: "id", value: source.recordId },
        { field: "providerId", value: input.providerId },
      ],
      select: ["organizationId", "domain", "oidcConfig"],
    });
    const domain = email.slice(email.lastIndexOf("@") + 1);
    if (
      typeof provider?.organizationId !== "string" ||
      !providerDomains(provider.domain).has(domain) ||
      !(await isOrganizationVerifiedDomain(requireAuthAdapterTransaction(), {
        organizationId: brandPersistedOrganizationId(provider.organizationId),
        domain,
      }))
    ) {
      return reject(SSO_REJECTION_CODE.emailDomainNotAllowed);
    }
    const existing = await database.findOne<{ id: string }>({
      model: "user",
      where: [{ field: "email", value: email }],
      select: ["id"],
    });
    if (existing !== null) {
      return reject(SSO_REJECTION_CODE.accountLinkUnavailable);
    }
    if (
      input.protocol === "oidc" &&
      classifyEntraIssuer(input.accountKey.issuer).type === "tenant" &&
      !input.providerUser.image &&
      provider.oidcConfig !== null
    ) {
      const stored = parseSsoOidcConfig(provider.oidcConfig);
      if (
        stored.isOk() &&
        stored.value.config.scopes?.some(
          (scope) => typeof scope === "string" && grantsProfileRead(scope),
        )
      ) {
        photoSource = "entra";
      }
    }
  }

  await authenticatedProvider.set({
    providerId: input.providerId,
    recordId: source.recordId,
    photoSource,
  });
  await rememberProviderProof({ email, providerId: input.providerId });
  return { action: "continue" };
};

/**
 * The `sso_provider_id` a session is created with, whatever the data says:
 *
 * - on a provider's callback, the provider row the callback verified; a
 *   callback whose verified provider is missing or differs refuses the
 *   session;
 * - on any other sign-in endpoint, null: it authenticates anew, whatever
 *   session the request already carries;
 * - elsewhere, the stored provenance of the session the request is signed in
 *   with, when the new session is that user's: Better Auth replaces the
 *   signed-in session when it enrolls or removes a second factor, and the
 *   replacement authenticates no differently. Null when the request carries
 *   no session, as on a pending sign-in's second step.
 */
export const ssoSessionProvenance = async (
  ctx: DatabaseHookContext,
  userId: SafeId<"user">,
): Promise<{ ssoProviderId: string | null }> => {
  const callbackProviderId = ssoCallbackProviderId(ctx);
  if (callbackProviderId !== undefined) {
    return {
      ssoProviderId: (await verifiedProvider(callbackProviderId)).recordId,
    };
  }
  // A session created outside any endpoint, by a server call, replaces no
  // signed-in session and authenticates through no provider.
  if (
    ctx === null ||
    ctx === undefined ||
    isSessionCreatingAuthPath(ctx.path)
  ) {
    return { ssoProviderId: null };
  }
  const signedIn = await getSessionFromCtx(ctx);
  if (signedIn === null || signedIn.user.id !== userId) {
    return { ssoProviderId: null };
  }
  // The stored row, read in the auth layer's current transaction: the
  // provenance is never returned, so the session object does not carry it.
  const adapter = await getCurrentAdapter(ctx.context.adapter);
  const stored = await adapter.findOne<{ ssoProviderId: string | null }>({
    model: "session",
    where: [
      { field: "id", value: signedIn.session.id },
      { field: "userId", value: userId },
    ],
    select: ["ssoProviderId"],
  });
  return { ssoProviderId: stored?.ssoProviderId ?? null };
};

/**
 * The session's provenance column as better-auth sees it: never client
 * input and never returned, so the decision reads only the stored row.
 */
export const SSO_SESSION_FIELDS = {
  ssoProviderId: {
    type: "string",
    required: false,
    input: false,
    returned: false,
  },
} as const;

/**
 * The account's provider generation as better-auth sees it: never client
 * input and never returned.
 */
export const SSO_ACCOUNT_FIELDS = {
  ssoProviderId: {
    type: "string",
    required: false,
    input: false,
    returned: false,
  },
} as const;

type IdentityProviderTokensCleared = {
  accessToken?: null;
  refreshToken?: null;
  idToken?: null;
};

const isSsoAccountWrite = (
  account: Record<string, unknown>,
  ctx: SsoEndpoint | null | undefined,
): boolean => {
  const providerId = account["providerId"];
  return (
    (typeof providerId === "string" && isSsoProviderId(providerId)) ||
    ssoCallbackProviderId(ctx) !== undefined
  );
};

/**
 * Sign-in only needs the identity provider's tokens during the callback and
 * nothing calls the provider afterwards, so keeping them would only add
 * stored credentials.
 */
const clearedTokens = (
  account: Record<string, unknown>,
): IdentityProviderTokensCleared => ({
  ...("accessToken" in account ? { accessToken: null } : {}),
  ...("refreshToken" in account ? { refreshToken: null } : {}),
  ...("idToken" in account ? { idToken: null } : {}),
});

/**
 * The fields an SSO account is updated with, or undefined for any other
 * account: the provider's tokens cleared. The generation never changes.
 */
export const ssoAccountUpdateFields = (
  account: Record<string, unknown>,
  ctx: SsoEndpoint | null | undefined,
): IdentityProviderTokensCleared | undefined =>
  isSsoAccountWrite(account, ctx) ? clearedTokens(account) : undefined;

/**
 * The fields an SSO account is created with, or undefined for any other
 * account: the provider's tokens cleared and the provider generation the
 * callback verified. An SSO account written without a verified generation
 * is refused.
 */
export const ssoAccountCreateFields = async (
  account: Record<string, unknown>,
  ctx: SsoEndpoint | null | undefined,
  onEntraSignup: () => Promise<void>,
): Promise<
  (IdentityProviderTokensCleared & { ssoProviderId: string }) | undefined
> => {
  if (!isSsoAccountWrite(account, ctx)) {
    return undefined;
  }
  const verified = await verifiedProvider(account["providerId"]);
  if (verified.photoSource === "entra") {
    await onEntraSignup();
  }
  return {
    ...clearedTokens(account),
    ssoProviderId: verified.recordId,
  };
};

/**
 * The fields an account created by an SSO sign-in is created with, or
 * undefined on any other endpoint: its address verified, because the
 * resolver admitted the sign-in only for an address the provider verified.
 */
export const ssoUserCreateFields = async (
  ctx: SsoEndpoint | null | undefined,
): Promise<{ emailVerified: true } | undefined> => {
  const callbackProviderId = ssoCallbackProviderId(ctx);
  if (callbackProviderId === undefined) {
    return undefined;
  }
  await verifiedProvider(callbackProviderId);
  return { emailVerified: true };
};

const SSO_OPTIONS = {
  resolveUser: resolveSsoUser,
  // The plugin sets the profile's `emailVerified` from the verified ID token
  // claim the provider's mapping names (`email_verified` by default, `xms_edov`
  // for an Entra ID tenant); the resolver admits only a verified address.
  // oxlint-disable-next-line typescript/no-deprecated -- the flag comes from the signed ID token (providers store no user-info endpoint), and the resolver still requires an address in one of the provider's DNS-verified domains and never links an existing account
  trustEmailVerified: true,
  // Membership follows the organization's own invitation and provisioning
  // rules; the plugin never adds members by provider or by domain.
  organizationProvisioning: { disabled: true },
  // An identity provider never rewrites the local name, email or picture.
  defaultOverrideUserInfo: false,
  // Server code writes provider rows; the plugin registers none.
  providersLimit: 0,
  // SAML2Int hardened defaults: SP-initiated only, strict timestamps,
  // InResponseTo replay protection, and no deprecated signature algorithms.
  saml: {
    enableInResponseToValidation: true,
    allowIdpInitiated: false,
    requireTimestamps: true,
    clockSkew: 120_000,
    algorithms: { onDeprecated: "reject" },
    maxResponseSize: 262_144,
    maxMetadataSize: 102_400,
  },
} satisfies SSOOptions;

/** The cookie the plugin keeps a SAML sign-in's RelayState in, signed. */
const SAML_RELAY_STATE_COOKIE = "relay_state";

/**
 * The cookie the assertion consumer leaves, signed with the provider id, when
 * it sends a provider-started sign-in back to start here. While it lives, a
 * second unsolicited response is not restarted again, and the web may start
 * that provider's sign-in without a click.
 */
const SSO_PROVIDER_START_COOKIE = "sso_provider_start";
const SSO_PROVIDER_START_MAX_AGE_SECONDS = 300;

/**
 * The cookie a completed SAML sign-in leaves, signed with its provider id:
 * the person chose that provider in this browser before. Only then does an
 * identity-provider-started sign-in start here without a click; elsewhere it
 * lands on the provider's sign-in button, because a signed response from an
 * identity provider proves nothing about what this browser's user wants.
 */
const SSO_PROVIDER_SIGNED_IN_COOKIE = "sso_provider_signed_in";
/** Browsers cap a cookie's lifetime at 400 days. */
const SSO_PROVIDER_SIGNED_IN_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

/**
 * Better Auth's cookie overrides for SSO: the SAML RelayState, provider start
 * and provider signed-in cookies are SameSite=None, so the identity
 * provider's form post to the assertion consumer carries them.
 */
export const SSO_COOKIE_OVERRIDES = {
  [SAML_RELAY_STATE_COOKIE]: {
    attributes: { sameSite: "none", secure: true, httpOnly: true },
  },
  [SSO_PROVIDER_START_COOKIE]: {
    attributes: { sameSite: "none", secure: true, httpOnly: true },
  },
  [SSO_PROVIDER_SIGNED_IN_COOKIE]: {
    attributes: { sameSite: "none", secure: true, httpOnly: true },
  },
} as const satisfies NonNullable<
  NonNullable<BetterAuthOptions["advanced"]>["cookies"]
>;

/** The plugin's error code for a response that answers no request. */
const SAML_UNSOLICITED_RESPONSE = "unsolicited_response";

/**
 * Whether a posted SAML response answers a request: its root element's
 * `InResponseTo`, read with the same samlify extractor the plugin's
 * validation reads it with. Unverified: it only routes the post.
 */
const postedResponseKind = (
  samlResponse: unknown,
): "answers_request" | "unsolicited" | "unreadable" => {
  if (typeof samlResponse !== "string" || samlResponse.length > 262_144) {
    return "unreadable";
  }
  const extracted = Result.try((): unknown =>
    Extractor.extract(
      // A SAML message is UTF-8; bytes that are not read as unreadable.
      new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.from(samlResponse.replace(/\s+/gu, ""), "base64"),
      ),
      [
        {
          key: "response",
          localPath: ["Response"],
          attributes: ["ID", "InResponseTo"],
        },
      ],
    ),
  );
  if (extracted.isErr() || !isRecord(extracted.value)) {
    return "unreadable";
  }
  const response = extracted.value["response"];
  if (!isRecord(response) || typeof response["id"] !== "string") {
    return "unreadable";
  }
  const inResponseTo = response["inResponseTo"];
  return typeof inResponseTo === "string" && inResponseTo !== ""
    ? "answers_request"
    : "unsolicited";
};

/**
 * Routes a post to the assertion consumer:
 *
 * - One whose RelayState the signed RelayState cookie this browser holds
 *   names goes on to the plugin.
 * - One that answers no request at all (no `InResponseTo`, the identity
 *   provider started the sign-in) goes on to the plugin too, which verifies
 *   it and refuses it as unsolicited: it never signs anyone in, and
 *   {@link restartProviderStartedSignIn} sends the browser to that
 *   provider's sign-in here instead.
 * - Any other post (it answers a request this browser did not start, cannot
 *   be read, or names no SAML provider) returns to the web sign-in page with
 *   `sso_browser_mismatch`, offering a known provider's sign-in again.
 */
const routeAssertionConsumerPost = createAuthMiddleware(async (ctx) => {
  if (ctx.method !== "POST") {
    return;
  }
  const body: unknown = ctx.body;
  const fields = isRecord(body) ? body : {};
  const relayState = fields["RelayState"];
  const bound = await ctx.getSignedCookie(
    ctx.context.createAuthCookie(SAML_RELAY_STATE_COOKIE).name,
    ctx.context.secret,
  );
  if (
    typeof relayState === "string" &&
    relayState !== "" &&
    bound === relayState
  ) {
    return;
  }
  const providerId =
    ssoCallbackProviderId(ctx) ??
    panic("an assertion consumer names its provider");
  const known = await isSamlProvider(ctx.context.adapter, providerId);
  if (known && postedResponseKind(fields["SAMLResponse"]) === "unsolicited") {
    return;
  }
  throw ctx.redirect(browserMismatchUrl(known ? providerId : null));
});

/**
 * The web sign-in page with `sso_browser_mismatch`; with a provider, it
 * offers that provider's sign-in again.
 */
const browserMismatchUrl = (providerId: string | null): string => {
  // The web app serves the sign-in page; PUBLIC_URL can be the API origin.
  const signInPage =
    providerId === null
      ? new URL("/auth", env.FRONTEND_URL)
      : ssoLaunchUrl({ origin: env.FRONTEND_URL, providerId });
  signInPage.searchParams.set("error", SSO_REJECTION_CODE.browserMismatch);
  return signInPage.toString();
};

/** Whether `providerId` names a stored SAML provider. */
const isSamlProvider = async (
  fallbackAdapter: Parameters<typeof getCurrentAdapter>[0],
  providerId: string,
): Promise<boolean> => {
  const adapter = await getCurrentAdapter(fallbackAdapter);
  const provider = await adapter.findOne<{ samlConfig: string | null }>({
    model: "ssoProvider",
    where: [{ field: "providerId", value: providerId }],
    select: ["samlConfig"],
  });
  return (provider?.samlConfig ?? null) !== null;
};

/**
 * A response the identity provider started, which the plugin verified and
 * refused as unsolicited, lands on that provider's sign-in page here instead
 * of an error. In a browser that completed a sign-in with that provider
 * before, the page starts the provider's sign-in at once, and the person,
 * signed in at the identity provider, needs no prompt; anywhere else it shows
 * the provider's sign-in button, so an identity provider cannot sign a
 * browser into an account its user did not choose. If the provider answers
 * the automatic start with another unsolicited response, the page shows
 * `sso_browser_mismatch` with the button instead of starting again. The
 * redirect only ever names this app's own sign-in page and the provider in
 * the path. It is a 302 like every assertion consumer redirect: Better Auth
 * keeps the endpoint's status when an after hook replaces its response, and
 * browsers follow a 302 to a POST with a GET.
 */
const restartProviderStartedSignIn = createAuthMiddleware(async (ctx) => {
  const returned: unknown = await Promise.resolve(ctx.context.returned);
  if (!isAPIError(returned)) {
    return;
  }
  const headers: unknown = returned.headers;
  const location = headers instanceof Headers ? headers.get("location") : null;
  if (location === null) {
    return;
  }
  const providerId =
    ssoCallbackProviderId(ctx) ??
    panic("an assertion consumer names its provider");
  const startCookie = ctx.context.createAuthCookie(SSO_PROVIDER_START_COOKIE, {
    maxAge: SSO_PROVIDER_START_MAX_AGE_SECONDS,
  });
  const started = await ctx.getSignedCookie(
    startCookie.name,
    ctx.context.secret,
  );
  const signedInCookie = ctx.context.createAuthCookie(
    SSO_PROVIDER_SIGNED_IN_COOKIE,
    { maxAge: SSO_PROVIDER_SIGNED_IN_MAX_AGE_SECONDS },
  );
  const error = new URL(location, "https://relative.invalid").searchParams.get(
    "error",
  );
  if (error !== SAML_UNSOLICITED_RESPONSE) {
    if (error === null) {
      // A completed sign-in: remember the provider in this browser, and let
      // the next click on the tile start afresh.
      await ctx.setSignedCookie(
        signedInCookie.name,
        providerId,
        ctx.context.secret,
        signedInCookie.attributes,
      );
      if (started !== null) {
        ctx.setCookie(startCookie.name, "", {
          ...startCookie.attributes,
          maxAge: 0,
        });
      }
    }
    return;
  }
  const signedInBefore =
    (await ctx.getSignedCookie(signedInCookie.name, ctx.context.secret)) ===
    providerId;
  if (!signedInBefore) {
    throw ctx.redirect(
      ssoLaunchUrl({ origin: env.FRONTEND_URL, providerId }).toString(),
    );
  }
  if (started === providerId) {
    ctx.setCookie(startCookie.name, "", {
      ...startCookie.attributes,
      maxAge: 0,
    });
    throw ctx.redirect(browserMismatchUrl(providerId));
  }
  await ctx.setSignedCookie(
    startCookie.name,
    providerId,
    ctx.context.secret,
    startCookie.attributes,
  );
  throw ctx.redirect(
    ssoProviderStartUrl({ origin: env.FRONTEND_URL, providerId }).toString(),
  );
});

/** Sign-in fields that look a provider up instead of naming it. */
const SSO_SIGN_IN_SEARCH_FIELDS = ["domain", "organizationSlug"] as const;

/** Why an SSO sign-in could not start: the connection must be set up again. */
const SSO_PROVIDER_RECONNECT_REQUIRED = "sso_provider_reconnect_required";

/**
 * Whether a stored OIDC configuration can sign anyone in. One stored before
 * endpoints were required cannot: the plugin would rediscover them from an
 * origin it does not trust.
 */
const canSignInWith = (oidcConfig: string): boolean => {
  const parsed = parseSsoOidcConfig(oidcConfig);
  if (parsed.isErr()) {
    return false;
  }
  const stored = parsed.value;
  switch (stored.type) {
    case "usable":
      return true;
    case "endpoints_missing":
      return false;
    default:
      stored satisfies never;
      return panic("unknown stored OIDC configuration state");
  }
};

/**
 * Holds sign-in to a provider id: looking a provider up by email domain
 * scans every provider. The email may still travel as the identity
 * provider's login hint. Refuses an OIDC provider stored without its
 * endpoints with a code that names the fix.
 */
const ssoProviderIdGate = createAuthMiddleware(async (ctx) => {
  const body: unknown = ctx.body;
  const fields = isRecord(body) ? body : {};
  const providerId = fields["providerId"];
  const providerType = fields["providerType"];
  if (
    typeof providerId !== "string" ||
    !isSsoProviderId(providerId) ||
    (providerType !== undefined &&
      providerType !== "oidc" &&
      providerType !== "saml") ||
    SSO_SIGN_IN_SEARCH_FIELDS.some((field) => fields[field] !== undefined) ||
    (fields[SSO_PROVIDER_START_FIELD] !== undefined &&
      fields[SSO_PROVIDER_START_FIELD] !== true)
  ) {
    throw new APIError("BAD_REQUEST", {
      message: "Sign in with an SSO provider id.",
    });
  }
  // A sign-in the web starts on its own is admitted only in the browser the
  // assertion consumer just sent back for this provider, so a link from
  // elsewhere cannot start one: it gets the plain launch link's button.
  if (
    fields[SSO_PROVIDER_START_FIELD] === true &&
    (await ctx.getSignedCookie(
      ctx.context.createAuthCookie(SSO_PROVIDER_START_COOKIE).name,
      ctx.context.secret,
    )) !== providerId
  ) {
    throw new APIError("BAD_REQUEST", {
      code: SSO_PROVIDER_START_REFUSED_CODE,
      message: "Start this single sign-on from its sign-in button.",
    });
  }
  if (providerType === "saml") {
    return;
  }
  const adapter = await getCurrentAdapter(ctx.context.adapter);
  const provider = await adapter.findOne<{ oidcConfig: string | null }>({
    model: "ssoProvider",
    where: [{ field: "providerId", value: providerId }],
    select: ["oidcConfig"],
  });
  const oidcConfig = provider?.oidcConfig ?? null;
  if (oidcConfig !== null && !canSignInWith(oidcConfig)) {
    throw new APIError("BAD_REQUEST", {
      code: SSO_PROVIDER_RECONNECT_REQUIRED,
      message:
        "This single sign-on connection must be set up again by an organization administrator.",
    });
  }
});

const authorizationRedirectSchema = v.looseObject({
  url: v.string(),
  redirect: v.boolean(),
});

/**
 * Adds the state-derived nonce to the identity provider's authorization URL;
 * the plugin sends none, and the callback refuses an ID token without it.
 */
const bindAuthorizationNonce = createAuthMiddleware(async (ctx) => {
  const returned: unknown = await Promise.resolve(ctx.context.returned);
  const redirect = v.safeParse(authorizationRedirectSchema, returned);
  if (!redirect.success) {
    return undefined;
  }
  const url = new URL(redirect.output.url);
  // SAML AuthnRequest redirects carry SAMLRequest instead of OIDC state.
  if (url.searchParams.has("SAMLRequest")) {
    return undefined;
  }
  const state = url.searchParams.get("state");
  if (state === null || state === "") {
    throw new APIError("INTERNAL_SERVER_ERROR", {
      message: "The SSO sign-in could not be started.",
    });
  }
  url.searchParams.set("nonce", stateNonce(ctx.context.secret, state));
  return ctx.json({ ...redirect.output, url: url.toString() });
});

/**
 * Carries a failed callback back with one stable public code and no
 * provider-supplied description.
 */
const publishCallbackError = createAuthMiddleware(async (ctx) => {
  const returned: unknown = await Promise.resolve(ctx.context.returned);
  if (!isAPIError(returned)) {
    return;
  }
  // A redirect the framework raises carries the context's Headers.
  const headers: unknown = returned.headers;
  const location = headers instanceof Headers ? headers.get("location") : null;
  if (location === null) {
    return;
  }
  // A relative return URL stays relative: it resolves against the origin the
  // browser is on, which this placeholder never replaces.
  const absolute = URL.canParse(location);
  const target = new URL(location, "https://relative.invalid");
  const error = target.searchParams.get("error");
  // Already public (a redirect stella's own hooks built): left as it is.
  if (
    error === null ||
    (publicSsoError(error) === error &&
      !target.searchParams.has("error_description"))
  ) {
    return;
  }
  target.searchParams.set("error", publicSsoError(error));
  target.searchParams.delete("error_description");
  throw ctx.redirect(
    absolute
      ? target.toString()
      : `${target.pathname}${target.search}${target.hash}`,
  );
});

/**
 * The SSO plugin with only the endpoints listed above mounted. Its schema
 * still declares the provider model the adapter reads, and its `init` stays:
 * it exempts the SAML assertion consumer from Better Auth's origin check,
 * because the identity provider's form posts from the provider's own origin
 * and a cross-site POST still carries the site's `SameSite=None` cookies.
 */
export const createSsoSignInPlugin = () => {
  const plugin = sso(SSO_OPTIONS);
  // The plugin defines `init` at runtime, but its published return type does
  // not declare it: read it through the generic plugin type, which also keeps
  // its exact type out of the whole auth type.
  const genericPlugin: BetterAuthPlugin = plugin;
  if (genericPlugin.hooks === undefined) {
    return panic(
      "The SSO plugin no longer defines hooks; review the sign-in wrapper.",
    );
  }
  const { before: upstreamBefore, after: upstreamAfter } = genericPlugin.hooks;
  if (upstreamBefore === undefined || upstreamAfter === undefined) {
    return panic(
      "The SSO plugin no longer defines its before and after hooks; review the sign-in wrapper.",
    );
  }
  return {
    id: plugin.id,
    version: plugin.version,
    init: genericPlugin.init,
    endpoints: {
      signInSSO: plugin.endpoints.signInSSO,
      callbackSSO: plugin.endpoints.callbackSSO,
      acsEndpoint: plugin.endpoints.acsEndpoint,
      spMetadata: plugin.endpoints.spMetadata,
    },
    hooks: {
      // The plugin's own hooks run first; stella's are added after them.
      before: [
        ...upstreamBefore,
        {
          matcher: (ctx) => ctx.path === SSO_SIGN_IN_PATH,
          handler: ssoProviderIdGate,
        },
        {
          matcher: (ctx) =>
            ctx.path?.startsWith(SSO_SAML_ACS_PATH_PREFIX) ?? false,
          handler: routeAssertionConsumerPost,
        },
      ],
      after: [
        ...upstreamAfter,
        {
          matcher: (ctx) => ctx.path === SSO_SIGN_IN_PATH,
          handler: bindAuthorizationNonce,
        },
        {
          matcher: (ctx) =>
            ctx.path?.startsWith(SSO_SAML_ACS_PATH_PREFIX) ?? false,
          handler: restartProviderStartedSignIn,
        },
        {
          matcher: (ctx) =>
            (ctx.path?.startsWith(SSO_CALLBACK_PATH_PREFIX) ?? false) ||
            (ctx.path?.startsWith(SSO_SAML_ACS_PATH_PREFIX) ?? false),
          handler: publishCallbackError,
        },
      ],
    },
    schema: plugin.schema,
    options: plugin.options,
  } satisfies BetterAuthPlugin;
};
