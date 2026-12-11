import { expect } from "bun:test";
import { decodeJwt } from "jose";
import * as v from "valibot";

import { MCP_DEFAULT_RESOURCE_SCOPES } from "@stll/api-contract";
import { authorizationRequestOf } from "@stll/api-contract/oauth-signed-request";
import { ssoSignInReturnUrls } from "@stll/api-contract/sso";

import { env } from "@/api/env";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { AUTH_CLIENT_ADDRESS_HEADER } from "@/api/lib/client-ip";
import { testClientAddress } from "@/api/tests/helpers/auth-request";
import {
  authorizeOAuthClient,
  consentOAuthClient,
  continueOAuthClient,
  OAUTH_CONSENT_PAGE_PATH,
  OAUTH_LOGIN_PAGE_PATH,
  OAUTH_ORGANIZATION_PAGE_PATH,
  readOAuthRedirect,
  readSignedQuery,
  registerOAuthClient,
  requestOAuthCodeExchange,
  SIGNED_OUT_BROWSER,
} from "@/api/tests/helpers/oauth-grant";
import type { RegisteredOAuthClient } from "@/api/tests/helpers/oauth-grant";
import type { BrowserJar } from "@/api/tests/helpers/sso-identity-provider";

// An MCP client's authorization whose first sign-in is the organization's
// SSO, step by step as the web pages take them: the provider sends the
// signed-out browser to sign-in with the signed request in the fragment, the
// sign-in page hands SSO the organization step as its destination, and that
// step picks the organization and continues to consent.

/** Scopes without `offline_access`: the grant answers with a signed token. */
const MCP_SCOPE = MCP_DEFAULT_RESOURCE_SCOPES.join(" ");

const signedAccessTokenSchema = v.looseObject({
  access_token: v.pipe(v.string(), v.minLength(1)),
});

export type SignedOutMcpAuthorization = {
  client: RegisteredOAuthClient;
  codeVerifier: string;
  /** The signed request the sign-in page received in its fragment. */
  signedQuery: string;
  /** The destination the sign-in page hands every sign-in method. */
  redirectTo: string;
  callbackURL: string;
  errorCallbackURL: string;
};

/** The organization step's address carrying a signed request in its fragment. */
const organizationStepFor = (signedQuery: string): string =>
  `${OAUTH_ORGANIZATION_PAGE_PATH}#${new URLSearchParams({ oauth_query: signedQuery }).toString()}`;

/**
 * A new MCP client authorizes from a browser with no stella session; its
 * sign-in page offers the SSO provider `providerId`.
 */
export const startSignedOutMcpAuthorization = async (
  providerId: string,
): Promise<SignedOutMcpAuthorization> => {
  const client = await registerOAuthClient();
  const { codeVerifier, redirect: loginPage } = await authorizeOAuthClient(
    SIGNED_OUT_BROWSER,
    client,
    MCP_SCOPE,
  );
  expect(loginPage.pathname).toBe(OAUTH_LOGIN_PAGE_PATH);
  const signedQuery = readSignedQuery(loginPage);
  const redirectTo = organizationStepFor(signedQuery);
  return {
    client,
    codeVerifier,
    signedQuery,
    redirectTo,
    ...ssoSignInReturnUrls({
      origin: new URL(env.FRONTEND_URL).origin,
      providerId,
      redirectTo,
    }),
  };
};

/**
 * The organization page's pick, as its `set-active` call sends it: the web
 * client adds the signed request from the page's fragment to the body.
 */
export const pickOrganizationForOAuth = async ({
  browser,
  organizationId,
  signedQuery,
}: {
  browser: BrowserJar;
  organizationId: string;
  signedQuery: string;
}): Promise<Response> =>
  await browser.send(
    new Request(getAuthEndpointUrl("organization/set-active"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
      },
      body: JSON.stringify({ organizationId, oauth_query: signedQuery }),
    }),
  );

/**
 * From the organization step the callback sent the browser to: pick the
 * organization, continue, consent and exchange the code. Returns the
 * organization the access token is scoped to.
 */
export const finishMcpAuthorization = async ({
  authorization,
  browser,
  organizationStep,
  organizationId,
}: {
  authorization: SignedOutMcpAuthorization;
  browser: BrowserJar;
  /** Where the SSO callback sent the browser. */
  organizationStep: URL;
  organizationId: string;
}): Promise<string | undefined> => {
  expect(organizationStep.pathname).toBe(OAUTH_ORGANIZATION_PAGE_PATH);
  const signedQuery = readSignedQuery(organizationStep);
  const picked = await pickOrganizationForOAuth({
    browser,
    organizationId,
    signedQuery,
  });
  expect(picked.status).toBe(200);
  const consentPage = await continueOAuthClient({ browser, signedQuery });
  expect(consentPage.pathname).toBe(OAUTH_CONSENT_PAGE_PATH);
  const codeRedirect = await consentOAuthClient({ browser, consentPage });
  const exchanged = await requestOAuthCodeExchange({
    client: authorization.client,
    codeVerifier: authorization.codeVerifier,
    redirect: codeRedirect,
  });
  expect(exchanged.status).toBe(200);
  const { access_token: accessToken } = v.parse(
    signedAccessTokenSchema,
    await exchanged.json(),
  );
  const orgId = decodeJwt(accessToken)["org_id"];
  return typeof orgId === "string" ? orgId : undefined;
};

/**
 * A page whose signed request expired starts the client's request again from
 * the authorization endpoint, as the same browser. Returns the page the
 * provider sends it to.
 */
export const restartExpiredAuthorization = async ({
  browser,
  signedQuery,
}: {
  browser: BrowserJar;
  signedQuery: string;
}): Promise<URL> => {
  const authorizeUrl = new URL(getAuthEndpointUrl("oauth2/authorize"));
  authorizeUrl.search = authorizationRequestOf(signedQuery).toString();
  const address = testClientAddress();
  return await readOAuthRedirect(
    await browser.send(
      new Request(authorizeUrl.href, {
        headers: {
          accept: "application/json",
          "x-forwarded-for": address,
          [AUTH_CLIENT_ADDRESS_HEADER]: address,
        },
      }),
    ),
  );
};
