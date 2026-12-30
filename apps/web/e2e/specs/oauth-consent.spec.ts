import type { APIRequestContext, Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

import {
  MCP_DEFAULT_RESOURCE_SCOPES,
  MCP_OAUTH_PROTOCOL_SCOPES,
} from "@stll/api-contract";
import { sha256Base64Url as hashSha256Base64Url } from "@stll/sha256/node";

import { getStorageKey } from "../../src/consts";
import { installContentSecurityPolicyCollector } from "../helpers/content-security-policy";
import type { AuthOk } from "../helpers/route-mock";
import { authJson, respond, staticBody } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const API_BASE_URL = process.env["E2E_API_URL"] ?? "http://localhost:3001";
const WEB_BASE_URL = process.env["E2E_WEB_URL"] ?? "http://localhost:3000";
const AUTH_BASE_URL = `${API_BASE_URL}/api/auth`;
const CONSENT_SCOPES = "openid profile stella:read stella:search";
const CALLBACK_PORT = 54_321;
const LOCALE_STORAGE_KEY = getStorageKey("i18n");
const RENDERED_HEADING_BINDING = "__oauthConsentRenderedHeading";
const ORGANIZATION_LOGO =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQ8UkDAAFuANd18Rx7AAAAAElFTkSuQmCC";

// The app isolates names supplied by an unverified publisher in both headings.
const claimedName = (id: string) => `\u2068Consent browser test ${id}\u2069`;
const token = () => randomUUID().replaceAll("-", "");
const loopbackRedirectUriFor = (id: string) =>
  `http://127.0.0.1:${CALLBACK_PORT}/oauth-consent/${id}`;
const hostedRedirectUriFor = (id: string) =>
  `https://oauth-client.example/callback/${id}`;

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

type RegisterClientOptions = {
  request: APIRequestContext;
  id: string;
  redirectUri: string;
  scopes?: string;
};

const registerClient = async ({
  request,
  id,
  redirectUri,
  scopes = CONSENT_SCOPES,
}: RegisterClientOptions): Promise<string> => {
  const response = await request.post(`${AUTH_BASE_URL}/oauth2/register`, {
    headers: { origin: new URL(WEB_BASE_URL).origin },
    data: {
      application_type: "native",
      client_name: `Consent browser test ${id}`,
      grant_types: ["authorization_code"],
      redirect_uris: [redirectUri],
      require_pkce: true,
      response_types: ["code"],
      scope: scopes,
      token_endpoint_auth_method: "none",
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return readClientId(await response.json());
};

type AuthorizeUrlOptions = {
  clientId: string;
  id: string;
  prompt?: "login" | "select_account";
  redirectUri: string;
  scopes?: string;
};

const authorizeUrlFor = ({
  clientId,
  id,
  prompt,
  redirectUri,
  scopes = CONSENT_SCOPES,
}: AuthorizeUrlOptions) => {
  const verifier = `oauth-consent-${id}`;
  const challenge = hashSha256Base64Url(verifier);
  const authorizeUrl = new URL(`${AUTH_BASE_URL}/oauth2/authorize`);
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("scope", scopes);
  authorizeUrl.searchParams.set("state", `state-${id}`);
  if (prompt !== undefined) {
    authorizeUrl.searchParams.set("prompt", prompt);
  }
  return authorizeUrl.toString();
};

const setEnglishLocale = async (page: Page) => {
  await page.addInitScript(
    ({ storageKey }) => {
      localStorage.setItem(
        storageKey,
        JSON.stringify({ state: { lang: "en" }, version: 0 }),
      );
    },
    { storageKey: LOCALE_STORAGE_KEY },
  );
};

type OpenConsentOptions = {
  scopes?: string;
  page: Page;
  clientId: string;
  id: string;
  redirectUri: string;
};

const openConsent = async ({
  page,
  clientId,
  id,
  redirectUri,
  scopes = CONSENT_SCOPES,
}: OpenConsentOptions) => {
  await page.goto(authorizeUrlFor({ clientId, id, redirectUri, scopes }), {
    waitUntil: "commit",
  });
  await expect(
    page.getByRole("heading", {
      name: `Connect ${claimedName(id)} to stella`,
    }),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
};

test("OAuth consent keeps its decision in view on a laptop and a phone", async ({
  context,
  page,
}) => {
  await setEnglishLocale(page);
  const csp = await installContentSecurityPolicyCollector(page);
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    const desktop = viewport.width >= 1280;
    const scopes = desktop
      ? [...MCP_DEFAULT_RESOURCE_SCOPES, ...MCP_OAUTH_PROTOCOL_SCOPES].join(" ")
      : CONSENT_SCOPES;
    const id = token();
    const redirectUri = hostedRedirectUriFor(id);
    const clientId = await registerClient({
      request: context.request,
      id,
      redirectUri,
      scopes,
    });
    await openConsent({ page, clientId, id, redirectUri, scopes });
    if (desktop) {
      await expect(page.getByRole("switch")).toHaveCount(2);
    }
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    for (const name of ["Allow", "Decline"]) {
      await expect(page.getByRole("button", { name })).toBeInViewport({
        ratio: 1,
      });
    }
    if (!desktop) {
      // On a phone the page is the only thing that scrolls, so a swipe that
      // starts anywhere moves the full list, and the answers stay in view over
      // it. A short screen, so that even a few permissions are taller than it.
      const short = { width: viewport.width, height: 480 };
      await page.setViewportSize(short);
      await page.getByRole("button", { name: /^Show all/u }).click();
      for (const name of ["Allow", "Decline"]) {
        await expect(page.getByRole("button", { name })).toBeInViewport({
          ratio: 1,
        });
      }
      await page.mouse.move(short.width / 2, short.height / 2);
      await page.mouse.wheel(0, 2000);
      await expect
        .poll(async () => await page.evaluate(() => window.scrollY))
        .toBeGreaterThan(0);
      for (const name of ["Allow", "Decline"]) {
        await expect(page.getByRole("button", { name })).toBeInViewport({
          ratio: 1,
        });
      }
      const scrollers = await page.evaluate(
        () =>
          [...document.querySelectorAll("body *")].filter(
            (element) => element.scrollTop > 0,
          ).length,
      );
      expect(scrollers).toBe(0);
      await expect(
        page.locator('[data-slot="scroll-area-scrollbar"]:visible'),
      ).toHaveCount(0);
      await page.mouse.wheel(0, -2000);
      await page.setViewportSize(viewport);
    }
    await csp.assertClean();
    // A registered client is unverified: its own name, no product mark.
    const warning = page.getByRole("button", {
      name: "Not verified by stella",
    });
    await expect(warning).toBeVisible();
    await expect(
      page.getByText("oauth-client.example", { exact: true }),
    ).toBeVisible();
    await warning.click();
    await expect(
      page.getByText("This app chose its own name.", { exact: false }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(
      page.getByText("This app chose its own name.", { exact: false }),
    ).toBeHidden();
    await expect(
      page.locator('[data-slot="verified-client-mark"]'),
    ).toHaveCount(0);
  }
});

test("OAuth consent skips loopback completion and keeps hosted completion", async ({
  context,
  page,
}) => {
  await setEnglishLocale(page);
  const apiRequest = context.request;
  // Headings the consent document rendered, reported from the page as they
  // appear so a heading shown just before the navigation is still recorded.
  const renderedHeadings: string[] = [];
  await page.exposeBinding(
    RENDERED_HEADING_BINDING,
    (_source, text: unknown) => {
      if (typeof text === "string") {
        renderedHeadings.push(text);
      }
    },
  );

  const scenarios = [
    { decision: "allow", destination: "loopback" },
    { decision: "allow", destination: "hosted" },
    { decision: "decline", destination: "loopback" },
  ] as const;
  for (const { decision, destination } of scenarios) {
    const id = token();
    const callbackUrl =
      destination === "loopback"
        ? loopbackRedirectUriFor(id)
        : hostedRedirectUriFor(id);
    const clientId = await registerClient({
      request: apiRequest,
      id,
      redirectUri: callbackUrl,
    });
    await page.route(`${callbackUrl}**`, async (route) => {
      await respond(
        route,
        staticBody({
          contentType: "text/html",
          body: "<!doctype html><title>OAuth callback received</title><p>Callback received</p>",
        }),
      );
    });

    await openConsent({ page, clientId, id, redirectUri: callbackUrl });
    await page.evaluate((binding) => {
      new MutationObserver(() => {
        const report: unknown = Reflect.get(window, binding);
        if (typeof report !== "function") {
          return;
        }
        for (const node of document.querySelectorAll("h1")) {
          Reflect.apply(report, window, [node.textContent]);
        }
      }).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    }, RENDERED_HEADING_BINDING);
    const callbackRequestPromise = page.waitForRequest((request) =>
      request.url().startsWith(callbackUrl),
    );
    const clickedAt = Date.now();
    await page
      .getByRole("button", {
        name: decision === "allow" ? "Allow" : "Decline",
      })
      .click();

    if (decision === "allow" && destination === "hosted") {
      await expect(
        page.getByRole("heading", {
          name: `Connected to ${claimedName(id)}`,
        }),
      ).toBeVisible();
    }

    const callbackRequest = await callbackRequestPromise;
    expect(callbackRequest.isNavigationRequest()).toBe(true);
    expect(callbackRequest.resourceType()).toBe("document");
    const callback = new URL(callbackRequest.url());
    await expect(page).toHaveURL(
      (url) =>
        url.origin === new URL(callbackUrl).origin &&
        url.pathname === new URL(callbackUrl).pathname,
    );

    const callbackParams = callback.searchParams;
    if (decision === "allow") {
      if (destination === "hosted") {
        expect(Date.now() - clickedAt).toBeGreaterThanOrEqual(800);
      } else {
        // Only the verified stella CLI is told the organization's name.
        expect(callbackParams.has("organization_name")).toBe(false);
        expect(renderedHeadings).not.toContain(
          `Connected to ${claimedName(id)}`,
        );
      }
      expect(callbackParams.get("code")).not.toBeNull();
    } else {
      expect(callbackParams.get("code")).toBeNull();
      expect(callbackParams.get("error")).toBeTruthy();
    }

    await page.unroute(`${callbackUrl}**`);
  }
});

test("account switching preserves the signed OAuth query through auth routing", async ({
  context,
  page,
}) => {
  await setEnglishLocale(page);
  const id = token();
  const redirectUri = loopbackRedirectUriFor(id);
  const clientId = await registerClient({
    request: context.request,
    id,
    redirectUri,
  });

  // Clear this browser session without revoking the shared authenticated fixture.
  let signOutWasIntercepted = false;
  await page.route(`${AUTH_BASE_URL}/sign-out`, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }

    signOutWasIntercepted = true;
    await context.clearCookies();
    await respond(route, authJson("sign-out", { success: true }));
  });

  await openConsent({ page, clientId, id, redirectUri });
  const initialUrl = new URL(page.url());
  const signedQuery = new URLSearchParams(initialUrl.hash.slice(1)).get(
    "oauth_query",
  );
  expect(signedQuery).not.toBeNull();
  const signedHash = initialUrl.hash;

  // The fixture's single organization is auto-selected, so auth routing
  // resumes OAuth instead of stopping on the organization screen. The server
  // re-signs the consent URL after set-active; check the signature on that request.
  const continuation = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === "/api/auth/organization/set-active" &&
      request.method() === "POST",
  );
  await page.goto(`${WEB_BASE_URL}/auth${signedHash}`, {
    waitUntil: "commit",
  });
  const continuationRequest = await continuation;
  expect(continuationRequest.postDataJSON()).toMatchObject({
    oauth_query: signedQuery,
  });
  await expect(
    page.getByRole("heading", {
      name: `Connect ${claimedName(id)} to stella`,
    }),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  await expect(page).toHaveURL((url) => url.pathname === "/consent");

  const queryBeforeSwitch = new URLSearchParams(
    new URL(page.url()).hash.slice(1),
  ).get("oauth_query");
  expect(queryBeforeSwitch).not.toBeNull();
  await page.getByRole("button", { name: "Use another account" }).click();

  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/auth" &&
      new URLSearchParams(url.hash.slice(1)).get("oauth_query") ===
        queryBeforeSwitch,
  );
  expect(signOutWasIntercepted).toBe(true);
  await expect
    .poll(
      async () =>
        (await (
          await context.request.get(`${AUTH_BASE_URL}/get-session`)
        ).json()) as unknown,
    )
    .toBeNull();
});

test("organization picker names the signed-in account and switches it without losing the OAuth request", async ({
  context,
  page,
}) => {
  await setEnglishLocale(page);
  const id = token();
  const redirectUri = loopbackRedirectUriFor(id);
  const clientId = await registerClient({
    request: context.request,
    id,
    redirectUri,
  });
  const sessionResponse = await context.request.get(
    `${AUTH_BASE_URL}/get-session`,
  );
  const session: unknown = await sessionResponse.json();
  const email =
    typeof session === "object" &&
    session !== null &&
    "user" in session &&
    typeof session.user === "object" &&
    session.user !== null &&
    "email" in session.user &&
    typeof session.user.email === "string"
      ? session.user.email
      : null;
  expect(email).not.toBeNull();

  // The fixture belongs to one organization, which the picker selects on its
  // own; a second membership in the list keeps the picker on screen.
  await page.route(`${AUTH_BASE_URL}/organization/list`, async (route) => {
    const response = await route.fetch();
    const organizations: AuthOk<"organization/list"> = await response.json();
    expect(Array.isArray(organizations)).toBe(true);
    await respond(
      route,
      authJson("organization/list", [
        ...organizations,
        {
          id: `second-organization-${id}`,
          logo: ORGANIZATION_LOGO,
          name: `Second organization ${id}`,
          slug: `second-organization-${id}`,
          createdAt: new Date().toISOString(),
        },
      ]),
      { response },
    );
  });

  // Clear this browser session without revoking the shared authenticated fixture.
  let signOutWasIntercepted = false;
  await page.route(`${AUTH_BASE_URL}/sign-out`, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }

    signOutWasIntercepted = true;
    await context.clearCookies();
    await respond(route, authJson("sign-out", { success: true }));
  });

  // The server sends a single-membership account straight to consent; take
  // the signed request from there and open the picker with it, as the
  // organization step of a multi-membership account receives it.
  await openConsent({ page, clientId, id, redirectUri });
  const signedHash = new URL(page.url()).hash;
  const signedQuery = new URLSearchParams(signedHash.slice(1)).get(
    "oauth_query",
  );
  expect(signedQuery).not.toBeNull();
  await page.goto(`${WEB_BASE_URL}/auth/organization${signedHash}`, {
    waitUntil: "commit",
  });
  await expect(
    page.getByText(`Second organization ${id}`, { exact: true }),
  ).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  const logo = page
    .getByRole("button", { name: `Second organization ${id}` })
    .locator("img");
  await expect(logo).toBeVisible();
  await expect(logo).toHaveAttribute("src", ORGANIZATION_LOGO);
  await expect(logo).toHaveJSProperty("naturalWidth", 1);
  await expect(
    page.getByText("Select an organization", { exact: true }),
  ).toBeVisible();

  await expect(page.getByText(/^Signed in as /u)).toBeVisible();
  await expect(
    page.getByRole("main").getByText(email ?? "", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Use another account" }).click();

  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/auth" &&
      new URLSearchParams(url.hash.slice(1)).get("oauth_query") === signedQuery,
  );
  expect(signOutWasIntercepted).toBe(true);
  await expect
    .poll(
      async () =>
        (await (
          await context.request.get(`${AUTH_BASE_URL}/get-session`)
        ).json()) as unknown,
    )
    .toBeNull();
});

test("a client asking for a fresh sign-in gets the sign-in form despite a session", async ({
  context,
  page,
}) => {
  await setEnglishLocale(page);
  const id = token();
  const redirectUri = loopbackRedirectUriFor(id);
  const clientId = await registerClient({
    request: context.request,
    id,
    redirectUri,
  });

  await page.goto(
    authorizeUrlFor({ clientId, id, prompt: "login", redirectUri }),
    {
      waitUntil: "commit",
    },
  );
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(page.getByPlaceholder("you@example.com")).toBeVisible();
  await expect(page).toHaveURL((url) => {
    const signedQuery = new URLSearchParams(url.hash.slice(1)).get(
      "oauth_query",
    );
    return (
      url.pathname === "/auth" &&
      signedQuery !== null &&
      (new URLSearchParams(signedQuery).get("prompt") ?? "")
        .split(" ")
        .includes("login")
    );
  });
  // Nothing is signed out until someone signs in.
  expect(
    await (await context.request.get(`${AUTH_BASE_URL}/get-session`)).json(),
  ).not.toBeNull();
});

test("a client asking for account selection gets the organization step with the account switch", async ({
  context,
  page,
}) => {
  await setEnglishLocale(page);
  const id = token();
  const redirectUri = loopbackRedirectUriFor(id);
  const clientId = await registerClient({
    request: context.request,
    id,
    redirectUri,
  });
  const organizationsResponse = await context.request.get(
    `${AUTH_BASE_URL}/organization/list`,
  );
  const organizations: unknown = await organizationsResponse.json();
  const [organization] = Array.isArray(organizations)
    ? (organizations as unknown[])
    : [];
  const organizationName =
    typeof organization === "object" &&
    organization !== null &&
    "name" in organization &&
    typeof organization.name === "string"
      ? organization.name
      : null;
  expect(organizationName).not.toBeNull();

  // The fixture's single organization would be picked on its own without
  // the prompt; with it, the step stays on screen.
  await page.goto(
    authorizeUrlFor({ clientId, id, prompt: "select_account", redirectUri }),
    {
      waitUntil: "commit",
    },
  );
  await expect(
    page.getByText("Select an organization", { exact: true }),
  ).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(page).toHaveURL((url) => url.pathname === "/auth/organization");
  await expect(page.getByText(/^Signed in as /u)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Use another account" }),
  ).toBeVisible();

  await page.getByRole("button", { name: organizationName ?? "" }).click();
  await expect(
    page.getByRole("heading", {
      name: `Connect ${claimedName(id)} to stella`,
    }),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
});

test("consent discloses permissions on demand and brands only verified locations", async ({
  context,
  page,
}) => {
  await setEnglishLocale(page);
  const scopes =
    "openid profile offline_access stella:read stella:documents_write stella:matters_write stella:contacts_write stella:billing_write stella:skills stella:templates";
  for (const scenario of [
    {
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      name: "Claude",
      publisher: "Anthropic",
    },
    {
      redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
      name: "ChatGPT",
      publisher: "OpenAI",
    },
    { redirectUri: hostedRedirectUriFor(token()), name: null, publisher: null },
  ]) {
    const id = token();
    const clientId = await registerClient({
      request: context.request,
      id,
      redirectUri: scenario.redirectUri,
      scopes,
    });
    await page.goto(
      authorizeUrlFor({
        clientId,
        id,
        redirectUri: scenario.redirectUri,
        scopes,
      }),
      { waitUntil: "commit" },
    );
    await expect(
      page.getByRole("heading", {
        name: `Connect ${scenario.name ?? claimedName(id)} to stella`,
      }),
    ).toBeVisible();
    if (scenario.publisher) {
      await expect(
        page.getByText(`Verified app by ${scenario.publisher}`),
      ).toBeVisible();
      await expect(
        page.locator('[data-slot="verified-client-mark"]'),
      ).toHaveCount(1);
      await expect(page.getByText("Not verified by stella")).toHaveCount(0);
    } else {
      await expect(page.getByText("Not verified by stella")).toBeVisible();
      await expect(
        page.locator('[data-slot="verified-client-mark"]'),
      ).toHaveCount(0);
    }
    await expect(page.locator('[data-slot="permission-row"]')).toHaveCount(3);
    // Changing and using start on for an app stella vouches for only.
    const change = page.getByRole("switch", { name: "Can change" });
    const use = page.getByRole("switch", { name: "Can use" });
    const whyOff = page.getByText("Switches start off because");
    if (scenario.publisher) {
      await expect(change).toBeChecked();
      await expect(use).toBeChecked();
      await expect(whyOff).toHaveCount(0);
    } else {
      await expect(change).not.toBeChecked();
      await expect(use).not.toBeChecked();
      await expect(whyOff).toBeVisible();
      await change.click();
      await expect(change).toBeChecked();
    }
    const permission = page.getByText(
      "Create, edit, and delete your documents",
      { exact: true },
    );
    await expect(permission).toBeHidden();
    const disclosure = page.locator(
      '[data-slot="consent-permissions"] button[aria-expanded]',
    );
    await disclosure.click();
    await expect(permission).toBeVisible();
    await disclosure.click();
    await expect(permission).toBeHidden();
    await expect(
      page.getByText(`Returns you to ${new URL(scenario.redirectUri).host}`, {
        exact: true,
      }),
    ).toBeVisible();
  }
});
