import { panic } from "better-result";
import * as v from "valibot";

import { MCP_DEFAULT_RESOURCE_SCOPES } from "@stll/api-contract";
import { sha256Bytes as hashSha256Bytes } from "@stll/sha256/browser";

import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { AUTH_CLIENT_ADDRESS_HEADER } from "@/api/lib/client-ip";
import { getMcpResourceUrl } from "@/api/mcp/constants";
import {
  sendAuthRequest,
  testClientAddress,
} from "@/api/tests/helpers/auth-request";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";

// Drives the OAuth provider the way a hosted MCP connector does: dynamic
// registration, the browser's authorize and consent steps, and the code
// exchange, all through the real Better Auth handler and database.

const REDIRECT_URI = "https://connector.example.test/oauth/callback";
const GRANTED_SCOPES = [...MCP_DEFAULT_RESOURCE_SCOPES, "offline_access"];

export type RegisteredOAuthClient = {
  clientId: string;
  clientSecret?: string;
};

export type OAuthGrant = {
  accessToken: string;
  refreshToken: string;
  scope: string;
};

const registrationSchema = v.looseObject({
  client_id: v.pipe(v.string(), v.minLength(1)),
  client_secret: v.optional(v.pipe(v.string(), v.minLength(1))),
});
const redirectSchema = v.looseObject({ url: v.string() });

const tokenSchema = v.looseObject({
  scope: v.string(),
  access_token: v.pipe(v.string(), v.minLength(1)),
  refresh_token: v.pipe(v.string(), v.minLength(1)),
});
const introspectionSchema = v.looseObject({ active: v.boolean() });

// Each request gets its own address so the provider's per-address rate limits
// never couple unrelated steps or suites.
const formRequest = (path: string, body: Record<string, string>) => {
  const address = testClientAddress();
  return new Request(getAuthEndpointUrl(path), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-forwarded-for": address,
      [AUTH_CLIENT_ADDRESS_HEADER]: address,
    },
    body: new URLSearchParams(body),
  });
};

const readJson = async <TSchema extends v.GenericSchema>(
  response: Response,
  schema: TSchema,
): Promise<v.InferOutput<TSchema>> => {
  if (!response.ok) {
    panic(
      `OAuth step failed with ${String(response.status)}: ${await response.text()}`,
    );
  }
  return v.parse(schema, await response.json());
};

/** Read the provider's JSON redirect answer to a browser step. */
export const readOAuthRedirect = async (response: Response): Promise<URL> =>
  new URL((await readJson(response, redirectSchema)).url);

/** Register a web client through the provider. */
export const registerOAuthClient = async (
  // For suites that register from documentation addresses of their own.
  clientAddress: string = testClientAddress(),
  tokenEndpointAuthMethod: "client_secret_post" | "none" = "client_secret_post",
  {
    clientName = "Example hosted connector",
    redirectUri = REDIRECT_URI,
  }: { clientName?: string; redirectUri?: string } = {},
): Promise<RegisteredOAuthClient> => {
  const response = await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl("oauth2/register"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": clientAddress,
        // What the server sets once it resolved the address; the handler is
        // called directly here, so set it as the server would.
        [AUTH_CLIENT_ADDRESS_HEADER]: clientAddress,
      },
      body: JSON.stringify({
        application_type: "web",
        client_name: clientName,
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: [redirectUri],
        response_types: ["code"],
        scope: GRANTED_SCOPES.join(" "),
        token_endpoint_auth_method: tokenEndpointAuthMethod,
      }),
    }),
  );
  const registered = await readJson(response, registrationSchema);
  if (tokenEndpointAuthMethod === "none") {
    if (registered.client_secret !== undefined) {
      panic("Public client must not receive a secret");
    }
    return { clientId: registered.client_id };
  }
  return {
    clientId: registered.client_id,
    clientSecret:
      registered.client_secret ??
      panic("Confidential client requires a secret"),
  };
};

const toCodeChallenge = async (verifier: string) =>
  Buffer.from(
    await hashSha256Bytes(new TextEncoder().encode(verifier)),
  ).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });

const readCode = (redirectUrl: string): string =>
  new URL(redirectUrl).searchParams.get("code") ??
  panic(`consent redirect carried no code: ${redirectUrl}`);

/** The web sign-in page the provider sends a browser to when it must sign in. */
export const OAUTH_LOGIN_PAGE_PATH = "/auth";

/** The web page the provider sends a browser to when consent is needed. */
export const OAUTH_CONSENT_PAGE_PATH = "/consent";

/**
 * The web page where a user in more than one organization picks the one a
 * grant is scoped to, before consent.
 */
export const OAUTH_ORGANIZATION_PAGE_PATH = "/auth/organization";

/**
 * The signed copy of the authorization request the provider hands a web page
 * in the fragment; the page posts it back unchanged to continue.
 */
export const readSignedQuery = (page: URL): string =>
  new URLSearchParams(page.hash.slice(1)).get("oauth_query") ??
  panic(`${page.pathname} redirect carried no signed query`);

type AuthorizationStart = {
  codeVerifier: string;
  /** Where the provider sends the browser next. */
  redirect: URL;
};

/** A browser that holds no session, as an MCP client's first visitor arrives. */
export const SIGNED_OUT_BROWSER = { cookieHeader: () => "" };

/** Start an authorization request as the browser, signed in or not. */
export const authorizeOAuthClient = async (
  browser: Pick<HumanBrowser, "cookieHeader">,
  client: RegisteredOAuthClient,
  // `null` sends no `scope` parameter at all.
  scope: string | null = GRANTED_SCOPES.join(" "),
  prompt?: string,
  redirectUri: string = REDIRECT_URI,
  // `null` names no resource, which ends in stored instead of signed tokens.
  resource: string | null = getMcpResourceUrl(),
): Promise<AuthorizationStart> => {
  const codeVerifier = `${Bun.randomUUIDv7()}${Bun.randomUUIDv7()}`;
  const authorizeUrl = new URL(getAuthEndpointUrl("oauth2/authorize"));
  authorizeUrl.search = new URLSearchParams({
    client_id: client.clientId,
    code_challenge: await toCodeChallenge(codeVerifier),
    code_challenge_method: "S256",
    redirect_uri: redirectUri,
    ...(resource === null ? {} : { resource }),
    response_type: "code",
    ...(scope === null ? {} : { scope }),
    ...(prompt === undefined ? {} : { prompt }),
    state: Bun.randomUUIDv7(),
  }).toString();

  const address = testClientAddress();
  const authorized = await readJson(
    await sendAuthRequest(
      getAuth(),
      new Request(authorizeUrl.href, {
        headers: {
          accept: "application/json",
          ...(browser.cookieHeader() === ""
            ? {}
            : { cookie: browser.cookieHeader() }),
          "x-forwarded-for": address,
          [AUTH_CLIENT_ADDRESS_HEADER]: address,
        },
      }),
    ),
    redirectSchema,
  );
  return { codeVerifier, redirect: new URL(authorized.url) };
};

/**
 * The organization step's continue call once the browser has signed in and
 * picked its organization: the signed query travels in the body, as the web
 * client posts it from the page's fragment. Returns the raw response.
 */
export const requestOAuthContinue = async ({
  browser,
  signedQuery,
}: {
  browser: Pick<HumanBrowser, "cookieHeader">;
  signedQuery: string;
}): Promise<Response> => {
  const address = testClientAddress();
  return await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl("oauth2/continue"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: browser.cookieHeader(),
        "x-forwarded-for": address,
        [AUTH_CLIENT_ADDRESS_HEADER]: address,
      },
      body: JSON.stringify({
        selected: true,
        postLogin: true,
        oauth_query: signedQuery,
      }),
    }),
  );
};

/** The organization step's continue call; the URL it sends the browser to. */
export const continueOAuthClient = async (
  options: Parameters<typeof requestOAuthContinue>[0],
): Promise<URL> => await readOAuthRedirect(await requestOAuthContinue(options));

type ConsentOptions = {
  browser: Pick<HumanBrowser, "cookieHeader">;
  consentPage: URL;
  /**
   * The scopes the person leaves on; every requested one when left out, as
   * the page answers with all its switches on. `unnamed` sends an answer that
   * names none, which the page itself never does.
   */
  scopes?: readonly string[] | "unnamed";
};

/** The `scope` an answer carries, or `null` for one that names none. */
const namedScope = (
  scopes: ConsentOptions["scopes"],
  signedQuery: string,
): string | null => {
  if (scopes === "unnamed") {
    return null;
  }
  return scopes === undefined
    ? new URLSearchParams(signedQuery).get("scope")
    : scopes.join(" ");
};

/** The consent page's accepting answer; returns the raw response. */
export const requestOAuthConsent = async ({
  browser,
  consentPage,
  scopes,
}: ConsentOptions): Promise<Response> => {
  if (consentPage.pathname !== OAUTH_CONSENT_PAGE_PATH) {
    panic(`expected the consent page, got ${consentPage.pathname}`);
  }
  const signedQuery = readSignedQuery(consentPage);
  const scope = namedScope(scopes, signedQuery);
  const address = testClientAddress();
  return await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl("oauth2/consent"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: browser.cookieHeader(),
        "x-forwarded-for": address,
        [AUTH_CLIENT_ADDRESS_HEADER]: address,
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: signedQuery,
        ...(scope === null ? {} : { scope }),
      }),
    }),
  );
};

/** Accept on the consent page the provider sent the browser to; the redirect carries the code. */
export const consentOAuthClient = async (
  options: ConsentOptions,
): Promise<URL> => await readOAuthRedirect(await requestOAuthConsent(options));

type ConsentAndExchangeOptions = ConsentOptions & {
  client: RegisteredOAuthClient;
  codeVerifier: string;
  /** The callback the authorization used, when not the default one. */
  redirectUri?: string;
};

/** Accept on the consent page the provider sent the browser to, then exchange the code. */
export const consentAndExchange = async ({
  browser,
  client,
  codeVerifier,
  consentPage,
  redirectUri = REDIRECT_URI,
  scopes,
}: ConsentAndExchangeOptions): Promise<OAuthGrant> =>
  await exchangeOAuthCode({
    client,
    codeVerifier,
    redirect: await consentOAuthClient({
      browser,
      consentPage,
      ...(scopes === undefined ? {} : { scopes }),
    }),
    redirectUri,
  });

type ExchangeOAuthCodeOptions = {
  client: RegisteredOAuthClient;
  codeVerifier: string;
  /** The redirect back to the client that carries the code. */
  redirect: URL;
  redirectUri?: string;
  resource?: string | null;
};

/** Present the code a redirect back to the client carries; returns the raw response. */
export const requestOAuthCodeExchange = async ({
  client,
  codeVerifier,
  redirect,
  redirectUri = REDIRECT_URI,
  resource = getMcpResourceUrl(),
}: ExchangeOAuthCodeOptions): Promise<Response> =>
  await sendAuthRequest(
    getAuth(),
    formRequest("oauth2/token", {
      client_id: client.clientId,
      ...(client.clientSecret === undefined
        ? {}
        : { client_secret: client.clientSecret }),
      code: readCode(redirect.href),
      code_verifier: codeVerifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      ...(resource === null ? {} : { resource }),
    }),
  );

/** Exchange the code a redirect back to the client carries. */
export const exchangeOAuthCode = async (
  options: ExchangeOAuthCodeOptions,
): Promise<OAuthGrant> => {
  const tokens = await readJson(
    await requestOAuthCodeExchange(options),
    tokenSchema,
  );
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    scope: tokens.scope,
  };
};

/**
 * Authorize and consent as the signed-in browser, then exchange the code.
 * The consent is scoped to the browser's active organization.
 */
export const grantOAuthClient = async (
  browser: HumanBrowser,
  client: RegisteredOAuthClient,
): Promise<OAuthGrant> => {
  const { codeVerifier, redirect: consentPage } = await authorizeOAuthClient(
    browser,
    client,
  );
  return await consentAndExchange({
    browser,
    client,
    codeVerifier,
    consentPage,
  });
};

type IntrospectOAuthTokenOptions = {
  client: RegisteredOAuthClient;
  token: string;
  tokenTypeHint: "access_token" | "refresh_token";
};

/**
 * Whether the provider still considers a token live (RFC 7662). A token the
 * provider no longer knows at all is reported as inactive too.
 */
export const isOAuthTokenActive = async ({
  client,
  token,
  tokenTypeHint,
}: IntrospectOAuthTokenOptions): Promise<boolean> => {
  const response = await sendAuthRequest(
    getAuth(),
    formRequest("oauth2/introspect", {
      client_id: client.clientId,
      ...(client.clientSecret === undefined
        ? {}
        : { client_secret: client.clientSecret }),
      token,
      token_type_hint: tokenTypeHint,
    }),
  );
  if (!response.ok) {
    return false;
  }
  return v.parse(introspectionSchema, await response.json()).active;
};

type RevokeOAuthTokenOptions = {
  client: RegisteredOAuthClient;
  token: string;
  /** `none` sends no `token_type_hint`. */
  tokenTypeHint: "access_token" | "refresh_token" | "none";
};

/** Present a token at the revocation endpoint (RFC 7009); returns the raw response. */
export const revokeOAuthToken = async ({
  client,
  token,
  tokenTypeHint,
}: RevokeOAuthTokenOptions): Promise<Response> =>
  await sendAuthRequest(
    getAuth(),
    formRequest("oauth2/revoke", {
      client_id: client.clientId,
      ...(client.clientSecret === undefined
        ? {}
        : { client_secret: client.clientSecret }),
      token,
      ...(tokenTypeHint === "none" ? {} : { token_type_hint: tokenTypeHint }),
    }),
  );

type RefreshOAuthGrantOptions = {
  client: RegisteredOAuthClient;
  refreshToken: string;
  resource?: string;
  scope?: string;
};

/** Present a refresh token at the token endpoint; returns the raw response. */
export const refreshOAuthGrant = async ({
  client,
  refreshToken,
  resource = getMcpResourceUrl(),
  scope,
}: RefreshOAuthGrantOptions): Promise<Response> =>
  await sendAuthRequest(
    getAuth(),
    formRequest("oauth2/token", {
      client_id: client.clientId,
      ...(client.clientSecret === undefined
        ? {}
        : { client_secret: client.clientSecret }),
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      resource,
      ...(scope === undefined ? {} : { scope }),
    }),
  );
