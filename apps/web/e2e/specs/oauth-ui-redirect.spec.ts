import {
  type APIRequestContext,
  request as playwrightRequest,
} from "@playwright/test";
import { randomUUID } from "node:crypto";

import {
  PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD,
  PROFESSIONAL_USE_STATEMENT_VERSION,
} from "@stll/api-contract/professional-use";
import { sha256Base64Url as hashSha256Base64Url } from "@stll/sha256/node";

import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const API_BASE_URL = process.env["E2E_API_URL"] ?? "http://localhost:3001";
const WEB_BASE_URL = process.env["E2E_WEB_URL"] ?? "http://localhost:3000";
const AUTH_BASE_URL = `${API_BASE_URL}/api/auth`;
const redirectUriFor = (token: string) =>
  `http://127.0.0.1:54321/callback/${token}`;

const readClientId = (value: unknown): string => {
  if (
    typeof value !== "object" ||
    value === null ||
    !("client_id" in value) ||
    typeof value.client_id !== "string"
  ) {
    throw new Error("OAuth registration response did not include client_id");
  }
  return value.client_id;
};

const registerBrowserExtension = async (
  request: APIRequestContext,
  token: string,
): Promise<string> => {
  const response = await request.post(`${AUTH_BASE_URL}/oauth2/register`, {
    data: {
      application_type: "native",
      client_name: `OAuth redirect browser test ${token}`,
      grant_types: ["authorization_code"],
      redirect_uris: [redirectUriFor(token)],
      require_pkce: true,
      response_types: ["code"],
      scope: "openid profile",
      token_endpoint_auth_method: "none",
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return readClientId(await response.json());
};

test("the real OAuth authorization redirect keeps its signed query in the fragment", async ({
  page,
}) => {
  const token = randomUUID().replaceAll("-", "");
  const verifier = `oauth-browser-${token}`;
  const challenge = hashSha256Base64Url(verifier);
  const apiRequest = await playwrightRequest.newContext({
    extraHTTPHeaders: { origin: new URL(WEB_BASE_URL).origin },
  });

  try {
    const clientId = await registerBrowserExtension(apiRequest, token);
    const authorizeUrl = new URL(`${AUTH_BASE_URL}/oauth2/authorize`);
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("redirect_uri", redirectUriFor(token));
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("scope", "openid profile");
    authorizeUrl.searchParams.set("state", `state-${token}`);

    await page.context().clearCookies();
    const authorizeResponsePromise = page.waitForResponse((response) => {
      const responseUrl = new URL(response.url());
      return (
        response.status() === 302 &&
        responseUrl.origin === authorizeUrl.origin &&
        responseUrl.pathname === authorizeUrl.pathname
      );
    });
    const requestUrls: string[] = [];
    page.on("request", (request) => {
      requestUrls.push(request.url());
    });

    await page.goto(authorizeUrl.toString(), { waitUntil: "commit" });
    const authorizeResponse = await authorizeResponsePromise;
    await expect(page.getByRole("heading", { name: /sign in/iu })).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    const locationHeader = authorizeResponse.headers()["location"];
    expect(locationHeader).toBeDefined();

    const redirect = new URL(locationHeader ?? "http://invalid");
    const frontendAuthUrl = new URL("/auth", `${WEB_BASE_URL}/`);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(
      `${frontendAuthUrl.origin}${frontendAuthUrl.pathname}`,
    );
    expect(redirect.search).toBe("");
    const bridgedQuery = new URLSearchParams(redirect.hash.slice(1)).get(
      "oauth_query",
    );
    expect(bridgedQuery).not.toBeNull();
    const bridgedParams = new URLSearchParams(bridgedQuery ?? "");
    expect(bridgedParams.get("client_id")).toBe(clientId);
    expect(bridgedParams.get("code_challenge")).toBe(challenge);
    expect(bridgedParams.get("redirect_uri")).toBe(redirectUriFor(token));
    expect(bridgedParams.get("scope")).toBe("openid profile");
    expect(bridgedParams.get("state")).toBe(`state-${token}`);
    expect(bridgedParams.get("sig")).not.toBeNull();

    expect(new URL(page.url()).hash).toBe(redirect.hash);

    // Complete a real sign-in in the browser context carrying the bridged
    // oauth_query so the session cookie stays attached to `page` and the
    // post-login continuation is navigated and rendered on frontend routes.
    const webOrigin = new URL(WEB_BASE_URL).origin;
    const email = `oauth-bridge-${token}@stella.dev`;
    const sendOtp = await page.request.post(
      `${AUTH_BASE_URL}/email-otp/send-verification-otp`,
      {
        data: { email, type: "sign-in" },
        headers: { origin: webOrigin },
      },
    );
    expect(sendOtp.ok(), await sendOtp.text()).toBe(true);
    const otpResponse = await page.request.get(
      `${API_BASE_URL}/dev-public/last-otp?email=${encodeURIComponent(email)}`,
      { headers: { origin: webOrigin } },
    );
    expect(otpResponse.ok(), await otpResponse.text()).toBe(true);
    const otpPayload: unknown = await otpResponse.json();
    if (
      typeof otpPayload !== "object" ||
      otpPayload === null ||
      !("otp" in otpPayload) ||
      typeof otpPayload.otp !== "string"
    ) {
      throw new Error("The development OTP response had no OTP");
    }

    const signInResponse = await page.request.post(
      `${AUTH_BASE_URL}/sign-in/email-otp`,
      {
        data: {
          email,
          otp: otpPayload.otp,
          [PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD]:
            PROFESSIONAL_USE_STATEMENT_VERSION,
          oauth_query: bridgedQuery,
        },
        headers: { origin: webOrigin },
      },
    );
    expect(signInResponse.ok(), await signInResponse.text()).toBe(true);
    const signInPayload: unknown = await signInResponse.json();
    expect(signInPayload).toEqual(
      expect.objectContaining({
        redirect: true,
        url: expect.any(String),
      }),
    );
    const redirectUrl =
      typeof signInPayload === "object" &&
      signInPayload !== null &&
      "url" in signInPayload &&
      typeof signInPayload.url === "string"
        ? signInPayload.url
        : "";
    const postLoginUrl = new URL(redirectUrl, `${WEB_BASE_URL}/`);
    expect(postLoginUrl.pathname.startsWith("/oauth-ui")).toBe(false);
    expect(postLoginUrl.searchParams.has("sig")).toBe(false);
    expect(["/auth", "/consent", "/auth/organization"]).toContain(
      postLoginUrl.pathname,
    );
    expect(
      new URLSearchParams(postLoginUrl.hash.slice(1)).get("oauth_query"),
    ).not.toBeNull();

    const continuationResponse =
      (await page.goto(postLoginUrl.toString(), {
        waitUntil: "domcontentloaded",
      })) ?? (await page.reload({ waitUntil: "domcontentloaded" }));
    expect(continuationResponse?.status()).toBe(200);
    await expect(page).toHaveURL(/\/(consent|auth\/organization)(#|$)/u, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expect(page.getByRole("heading").first()).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });

    const signedRequestUrls = requestUrls.filter((url) => {
      try {
        return new URL(url).searchParams.has("sig");
      } catch {
        return false;
      }
    });
    expect(signedRequestUrls).toEqual([]);
    const oauthUiRequestUrls = requestUrls.filter((url) => {
      try {
        return new URL(url).pathname.startsWith("/oauth-ui");
      } catch {
        return false;
      }
    });
    expect(oauthUiRequestUrls).toEqual([]);
  } finally {
    await apiRequest.dispose();
  }
});
