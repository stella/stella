import { panic } from "better-result";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  mock,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as v from "valibot";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { sha256Base64Url } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import type { LoopbackCallback } from "../../../../packages/cli/src/auth/loopback-listener.ts";

const testFetchState = createTestFetch();

/**
 * stella's own native clients signing in end to end against the real server
 * and auth handler. The CLI runs its own sign-in code, with only the browser
 * and its loopback listener simulated. The mobile app is an app of its own,
 * so its sign-in is replayed here at the protocol level, as the app's
 * sign-in code performs it (discovery, the app's client document, PKCE, the
 * person's consent, the code exchange); the app's own tests cover that code. The app's token then reads matters over REST,
 * and every place it must not reach refuses it.
 *
 * The deployment's public address is https here, as in production, set on
 * the parsed configuration that every request reads. Requests to it are
 * served in process by the local server.
 */

const PUBLIC_URL = "https://stella-api.example.com";
const { env } = await import("@/api/env");
const testState = createTestState({ file: import.meta.path, config: env });
testState.setConfig("PUBLIC_URL", PUBLIC_URL);

const { eq, and } = await import("drizzle-orm");
const { decodeJwt } = await import("jose");
const { account, oauthConsent, session, user } =
  await import("@/api/db/auth-schema");
const { linkCompanyAccount } =
  await import("@/api/tests/helpers/sso-identity-provider");
const { resolveRequestAuth } = await import("@/api/lib/auth");
const { authenticateMcpRequest } = await import("@/api/mcp/auth");
const { authenticateLegalResolveToken } =
  await import("@/api/handlers/legal-resolve/authentication");
const { resolveMachineApiKeySession } = await import("@/api/mcp/api-key-auth");
const { getMcpResourceUrl } = await import("@/api/mcp/constants");
const { memberSessionStreamBinding, sseResponse, sweepBoundStreams } =
  await import("@/api/lib/sse");
const { getAuth } = await import("@/api/lib/auth");
const { apiApp } = await import("@/api/server");
const { serveForTest } = await import("@/api/tests/helpers/test-server");
const { initAgentAuthTestDb, releaseAgentAuthTestDb } =
  await import("@/api/tests/helpers/mock-agent-auth-db");
const { signInHuman } = await import("@/api/tests/helpers/human-session");
const { rootDb } = await import("@/api/db/root");
const {
  chatMessages,
  chatThreads,
  entities,
  entityVersions,
  unsavedDocumentCopies,
  workspaceMembers,
  workspaces,
} = await import("@/api/db/schema");
const { toPersistedChatMessageContentV3 } =
  await import("@/api/handlers/chat/chat-message-parts");
const { upsertChatThreadSearchDocument } =
  await import("@/api/lib/search/index-chat");
const { createSafeId, toSafeId } = await import("@/api/lib/branded-types");
const { readNotificationOverrides } = await import("@/api/lib/db/account-row");
const { readSignedQuery } = await import("@/api/tests/helpers/oauth-grant");
const { installScriptedProvider } =
  await import("@/api/tests/helpers/chat-scripted-provider");
const { login } = await import("../../../../packages/cli/src/auth/login.ts");
const { CLI_DEFAULT_RESOURCE_SCOPES, CLI_REQUIRED_SCOPES } =
  await import("../../../../packages/cli/src/auth/constants.ts");
const { CLI_CLIENT_METADATA_PATH, buildCliClientMetadataDocument } =
  await import("@stll/cli/client-metadata-document");
const {
  MOBILE_CLIENT_METADATA_PATH,
  MOBILE_IDENTITY_SCOPES,
  MOBILE_SCOPES,
  buildMobileClientMetadataDocument,
  mobileRedirectUri,
} = await import("@stll/api-contract/mobile-client");
const { apiOAuthResourceUrl } =
  await import("@stll/api-contract/api-oauth-resource");
const { readCredentialFile } =
  await import("../../../../packages/cli/src/auth/credential-store.ts");

const api = serveForTest(apiApp);

const MOBILE_CLIENT_ID = `${PUBLIC_URL}${MOBILE_CLIENT_METADATA_PATH}`;
/** The installed app signing in here is the production build. */
const MOBILE_REDIRECT_URI_PRODUCTION = mobileRedirectUri("production");

const CLI_CLIENT_ID = `${PUBLIC_URL}${CLI_CLIENT_METADATA_PATH}`;
/** Where the CLI is pointed: the deployment's public address. */
const SERVER_URL = PUBLIC_URL;
/** Where the test server actually answers. */
const LOCAL_URL = env.BETTER_AUTH_URL;

/** Every request the CLI or the simulated browser makes, served in process. */
const serveInProcess = async (
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => {
  const source = input instanceof Request ? input : undefined;
  const url = new URL(input instanceof Request ? input.url : input);
  const body = init?.body ?? (source ? await source.text() : undefined);
  const local = new Request(
    new URL(`${url.pathname}${url.search}`, LOCAL_URL).toString(),
    {
      method: init?.method ?? source?.method ?? "GET",
      headers: new Headers(init?.headers ?? source?.headers),
      ...(body ? { body } : {}),
    },
  );
  return url.pathname.startsWith("/api/auth/")
    ? await sendAuthRequest(getAuth(), local)
    : await api.fetch(local);
};

const redirectSchema = v.looseObject({ url: v.string() });

type Browser = Awaited<ReturnType<typeof signInHuman>>;

/** The consent a signed-in user gives in the browser, ending at the client's redirect. */
const consentInBrowser = async (
  browser: Browser,
  authorizeUrl: string,
  choice: "all" | "omit-create" = "all",
): Promise<URL> => {
  const requested = new URL(authorizeUrl).searchParams.get("scope");
  const scope =
    choice === "omit-create" && requested !== null
      ? requested
          .split(" ")
          .filter((entry) => entry !== "stella:organization_create")
          .join(" ")
      : requested;
  const authorized = await serveInProcess(authorizeUrl, {
    headers: { accept: "application/json", cookie: browser.cookieHeader() },
  });
  const consentPage = new URL(
    v.parse(redirectSchema, await authorized.json()).url,
  );
  const consented = await serveInProcess(
    new URL("/api/auth/oauth2/consent", SERVER_URL),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: browser.cookieHeader(),
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: readSignedQuery(consentPage),
        // Everything asked for, as with every switch on.
        ...(scope === null ? {} : { scope }),
      }),
    },
  );
  return new URL(v.parse(redirectSchema, await consented.json()).url);
};

/** The CLI's loopback listener receiving that redirect. */
const approveInBrowser = async (
  browser: Browser,
  authorizeUrl: string,
  choice: "all" | "omit-create" = "all",
): Promise<LoopbackCallback> => {
  const callback = await consentInBrowser(browser, authorizeUrl, choice);
  return {
    kind: "success",
    code: callback.searchParams.get("code") ?? "",
    organizationName: callback.searchParams.get("organization_name"),
    state: callback.searchParams.get("state") ?? "",
  };
};

const configDirs: string[] = [];

/** Run `stella auth login` as the CLI does, with `browser` approving. */
const cliLogin = async (
  browser: Browser,
  choice: "all" | "omit-create" = "all",
) => {
  const configDir = await mkdtemp(path.join(os.tmpdir(), "stella-cli-login-"));
  configDirs.push(configDir);
  let delivered: LoopbackCallback | undefined;
  const result = await login(
    process,
    {
      configDir,
      orgHint: undefined,
      requiredScopes: CLI_REQUIRED_SCOPES,
      resourceScopes: CLI_DEFAULT_RESOURCE_SCOPES,
      serverFlag: SERVER_URL,
    },
    {
      openInBrowser: async (authorizeUrl) => {
        const request = new URL(authorizeUrl);
        request.searchParams.set("prompt", "none");
        const silent = await serveInProcess(request, {
          headers: {
            accept: "application/json",
            cookie: browser.cookieHeader(),
          },
        });
        const redirect = new URL(
          v.parse(redirectSchema, await silent.json()).url,
        );
        expect(redirect.pathname).toBe("/callback");
        expect(redirect.searchParams.get("error")).toBe("interaction_required");
        expect(redirect.searchParams.has("code")).toBe(false);
        request.searchParams.delete("prompt");
        delivered = await approveInBrowser(browser, request.href, choice);
        return { status: "opened" };
      },
      startLoopbackListener: async () => ({
        port: 43_123,
        redirectUri: "http://127.0.0.1:43123/callback",
        waitForCallback: async () =>
          delivered ?? { kind: "error", error: "no_callback" },
        finish: async () => {
          // The test browser reads no finish page.
        },
        close: () => {},
      }),
    },
  );
  if (result.isErr()) {
    throw result.error;
  }
  return result.value;
};

const authorizationServerSchema = v.looseObject({
  issuer: v.string(),
  authorization_endpoint: v.string(),
  token_endpoint: v.string(),
  client_id_metadata_document_supported: v.optional(v.boolean()),
});

const tokenResponseSchema = v.looseObject({
  access_token: v.string(),
  refresh_token: v.string(),
});

/** The app's token request, as a form like the app sends. */
const requestTokens = async (
  tokenEndpoint: string,
  parameters: Record<string, string>,
) => {
  const response = await serveInProcess(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(parameters).toString(),
  });
  expect(response.status).toBe(200);
  return v.parse(tokenResponseSchema, await response.json());
};

const base64Url = (bytes: Uint8Array) =>
  Buffer.from(bytes).toString("base64url");

/**
 * Sign the mobile app in as it does on a phone, with `browser` approving.
 * `scopes` narrows the grant, as a person declining part of it would.
 */
const mobileSignIn = async (
  browser: Browser,
  scopes: readonly string[] = MOBILE_SCOPES,
) => {
  const discovered = await serveInProcess(
    new URL("/api/auth/.well-known/oauth-authorization-server", SERVER_URL),
  );
  const metadata = v.parse(authorizationServerSchema, await discovered.json());
  expect(metadata.client_id_metadata_document_supported).toBe(true);
  const resource = apiOAuthResourceUrl(SERVER_URL);
  const codeVerifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64Url(crypto.getRandomValues(new Uint8Array(16)));
  const authorize = new URL(metadata.authorization_endpoint);
  for (const [name, value] of Object.entries({
    response_type: "code",
    client_id: MOBILE_CLIENT_ID,
    redirect_uri: MOBILE_REDIRECT_URI_PRODUCTION,
    code_challenge: sha256Base64Url(codeVerifier),
    code_challenge_method: "S256",
    state,
    resource,
    scope: scopes.join(" "),
    prompt: "consent",
  })) {
    authorize.searchParams.set(name, value);
  }
  const callback = await consentInBrowser(browser, authorize.toString());
  expect(`${callback.protocol}${callback.pathname}`).toBe(
    MOBILE_REDIRECT_URI_PRODUCTION,
  );
  expect(callback.searchParams.get("state")).toBe(state);
  const tokens = await requestTokens(metadata.token_endpoint, {
    grant_type: "authorization_code",
    client_id: MOBILE_CLIENT_ID,
    code: callback.searchParams.get("code") ?? "",
    code_verifier: codeVerifier,
    redirect_uri: MOBILE_REDIRECT_URI_PRODUCTION,
    resource,
  });
  return {
    session: {
      clientId: MOBILE_CLIENT_ID,
      tokenEndpoint: metadata.token_endpoint,
      resource,
      refreshToken: tokens.refresh_token,
    },
    access: { token: tokens.access_token },
  };
};

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const signInWithOrganization = async (email: string) => {
  const browser = await signInHuman(email);
  const organization = await getAuth().api.createOrganization({
    body: { name: "CLI sign-in", slug: `cli-${Bun.randomUUIDv7()}` },
    headers: browser.headers(),
  });
  await browser.setActiveOrganization(organization.id);
  return { ...browser, organizationId: organization.id };
};

let fetchSpy: Mock<typeof globalThis.fetch>;

testState.beforeAll(async () => {
  await initAgentAuthTestDb();
});

afterAll(async () => {
  testFetchState.restore();
  await api.stop();
  await Promise.all(
    configDirs.map(async (dir) => {
      await rm(dir, { force: true, recursive: true });
    }),
  );
  await releaseAgentAuthTestDb();
});

beforeEach(() => {
  fetchSpy = Object.assign(
    mock(Object.assign(serveInProcess, { preconnect: fetch.preconnect })),
    { preconnect: globalThis.fetch.preconnect },
  );
  testFetchState.set(asFetchMock(fetchSpy));
});

const cliCredential = async (browser: Browser) => {
  const loginResult = await cliLogin(browser);
  const stored = await readCredentialFile(configDirs.at(-1) ?? "");
  const credential = v.parse(
    v.object({
      refreshToken: v.string(),
      accessToken: v.string(),
      scope: v.string(),
    }),
    stored.credentials.at(0),
  );
  expect(credential.scope).toBe(loginResult.grantedScopes);
  return { ...credential, organizationNotice: loginResult.organizationNotice };
};

const refreshCli = async (refreshToken: string) =>
  await serveInProcess(new URL("/api/auth/oauth2/token", SERVER_URL), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: CLI_CLIENT_ID,
      refresh_token: refreshToken,
      resource: getMcpResourceUrl("advanced"),
    }).toString(),
  });

describe("stella CLI client document", () => {
  test("a company sign-in gives the CLI its firm permissions and the phone its ordinary access", async () => {
    const browser = await signInWithOrganization("cli-company@example.test");
    const generation = await linkCompanyAccount(rootDb, browser);
    await rootDb
      .update(session)
      .set({ ssoProviderId: generation })
      .where(eq(session.userId, browser.userId));
    const cli = await cliCredential(browser);
    expect(cli.organizationNotice).toContain(
      "sign in with your email and connect it again",
    );
    const expected = CLI_DEFAULT_RESOURCE_SCOPES.filter(
      (scope) => scope !== "stella:organization_create",
    );
    const scopes = cli.scope.split(" ");
    expect(scopes).toEqual(expect.arrayContaining(expected));
    expect(scopes).not.toContain("stella:organization_create");
    const refreshed = await refreshCli(cli.refreshToken);
    expect(refreshed.status).toBe(200);
    const next = v.parse(tokenResponseSchema, await refreshed.json());
    for (const token of [cli.accessToken, next.access_token]) {
      expect(decodeJwt(token)["stella_sign_in_method"]).toBe("your email");
      const admitted = await authenticateMcpRequest(token, {
        mode: "advanced",
        resolveApiKeySession: resolveMachineApiKeySession,
      });
      expect(admitted.isOk()).toBe(true);
      const actual = v.parse(v.string(), decodeJwt(token)["scope"]).split(" ");
      expect(actual).toContain("stella:read");
      expect(actual).not.toContain("stella:organization_create");
    }
    const phone = await mobileSignIn(browser);
    expect(
      (
        await serveInProcess(new URL("/v1/workspaces", SERVER_URL), {
          headers: bearer(phone.access.token),
        })
      ).status,
    ).toBe(200);
  });

  test("leaving organization creation off by choice needs no different sign-in", async () => {
    const browser = await signInWithOrganization("cli-chosen@example.test");
    const result = await cliLogin(browser, "omit-create");
    expect(result.grantedScopes.split(" ")).not.toContain(
      "stella:organization_create",
    );
    expect(result.organizationNotice).toBeUndefined();
  });

  test("a company approval leaves the first computer's email approval in place", async () => {
    const first = await signInWithOrganization("cli-separate@example.test");
    const initial = await cliCredential(first);
    const permission = "stella:organization_create";
    expect(initial.scope.split(" ")).toContain(permission);
    const readApproval = async () =>
      (
        await rootDb
          .select({
            id: oauthConsent.id,
            approved: oauthConsent.independentAt,
            scopes: oauthConsent.scopes,
          })
          .from(oauthConsent)
          .where(
            and(
              eq(oauthConsent.userId, first.userId),
              eq(oauthConsent.clientId, CLI_CLIENT_ID),
              eq(oauthConsent.referenceId, first.organizationId),
            ),
          )
      ).at(0);
    const approval =
      (await readApproval()) ?? panic("The first computer needs an approval");
    expect(approval.approved).toBeInstanceOf(Date);
    const second = await signInHuman(first.email);
    await second.setActiveOrganization(first.organizationId);
    const current = await getAuth().api.getSession({
      headers: second.headers(),
    });
    if (!current) {
      panic("The second computer needs a session");
    }
    const generation = await linkCompanyAccount(rootDb, first);
    await rootDb
      .update(session)
      .set({ ssoProviderId: generation })
      .where(eq(session.id, current.session.id));
    const restricted = await cliCredential(second);
    expect(restricted.scope.split(" ")).not.toContain(permission);
    expect((await readApproval())?.scopes).not.toContain(permission);
    const refreshed = await refreshCli(initial.refreshToken);
    expect(refreshed.status).toBe(200);
    const renewed = v.parse(tokenResponseSchema, await refreshed.json());
    expect(
      v.parse(v.string(), decodeJwt(renewed.access_token)["scope"]).split(" "),
    ).toContain(permission);
    expect(
      (
        await authenticateMcpRequest(renewed.access_token, {
          mode: "advanced",
          resolveApiKeySession: resolveMachineApiKeySession,
        })
      ).isOk(),
    ).toBe(true);
    const retained =
      (await readApproval()) ?? panic("The approval must remain after refresh");
    expect(retained.id).toBe(approval.id);
    expect(retained.approved).toEqual(approval.approved);
  });

  for (const history of ["never", "company", "narrower"] as const) {
    test(`two CLI approvals with ${history} company history`, async () => {
      const browser = await signInWithOrganization(
        `cli-two-${history}@example.test`,
      );
      const first = await cliCredential(browser);
      const grant = and(
        eq(oauthConsent.userId, browser.userId),
        eq(oauthConsent.clientId, CLI_CLIENT_ID),
      );
      await getAuth().api.signOut({ headers: browser.headers() });
      await rootDb
        .update(oauthConsent)
        .set({ independentAt: null, grantingSessionId: null })
        .where(grant);
      if (history === "narrower") {
        // Earlier answers could leave a refresh token with more permissions.
        await rootDb
          .update(oauthConsent)
          .set({ scopes: ["stella:read"] })
          .where(grant);
      }
      if (history !== "never") {
        await linkCompanyAccount(rootDb, browser);
      }
      const other = await signInHuman(browser.email);
      await other.setActiveOrganization(browser.organizationId);
      const second = await cliCredential(other);
      const original = await refreshCli(first.refreshToken);
      const renewed = await refreshCli(second.refreshToken);
      expect(renewed.status).toBe(200);
      expect(original.status).toBe(history === "never" ? 200 : 400);
      if (history !== "never") {
        expect(await original.json()).toMatchObject({ error: "invalid_grant" });
      }
      for (const response of history === "never"
        ? [original, renewed]
        : [renewed]) {
        const next = v.parse(tokenResponseSchema, await response.json());
        expect(
          (
            await authenticateMcpRequest(next.access_token, {
              mode: "advanced",
              resolveApiKeySession: resolveMachineApiKeySession,
            })
          ).isOk(),
        ).toBe(true);
      }
    });
  }
  for (const history of ["none", "link", "session", "independent"] as const) {
    test(`CLI refresh after sign-out with ${history} history`, async () => {
      const browser = await signInWithOrganization(
        `cli-${history}@example.test`,
      );
      const credential = await cliCredential(browser);
      expect(credential.scope.split(" ")).toContain(
        "stella:organization_create",
      );
      const grant = and(
        eq(oauthConsent.userId, browser.userId),
        eq(oauthConsent.clientId, CLI_CLIENT_ID),
      );
      const readGrant = async () =>
        (await rootDb.select().from(oauthConsent).where(grant)).at(0);
      await getAuth().api.signOut({ headers: browser.headers() });
      const generation = Bun.randomUUIDv7();
      if (history === "link" || history === "independent") {
        const id = Bun.randomUUIDv7();
        await rootDb.insert(account).values({
          id,
          userId: browser.userId,
          ssoProviderId: generation,
          providerId: `sso_${generation}`,
          accountId: Bun.randomUUIDv7(),
          updatedAt: new Date(0),
        });
        if (history === "independent") {
          await rootDb.delete(account).where(eq(account.id, id));
        }
      }
      if (history === "session" || history === "independent") {
        await rootDb.insert(session).values({
          id: Bun.randomUUIDv7(),
          userId: browser.userId,
          token: Bun.randomUUIDv7(),
          ssoProviderId: generation,
          expiresAt: new Date(0),
          updatedAt: new Date(0),
        });
      }
      if (history !== "independent") {
        // A consent from before the browser proof was recorded.
        await rootDb
          .update(oauthConsent)
          .set({ independentAt: null, grantingSessionId: null })
          .where(grant);
      }
      const before = await readGrant();
      const admitted = await authenticateMcpRequest(credential.accessToken, {
        mode: "advanced",
        resolveApiKeySession: resolveMachineApiKeySession,
      });
      const response = await refreshCli(credential.refreshToken);
      const reconnect = history === "link" || history === "session";
      expect({ access: admitted.isOk(), refresh: response.status }).toEqual({
        access: !reconnect,
        refresh: reconnect ? 400 : 200,
      });
      if (reconnect) {
        if (admitted.isErr()) {
          expect(admitted.error).toMatchObject({ recovery: "reconnect" });
        }
        expect(await response.json()).toMatchObject({
          error: "invalid_grant",
          error_description:
            "Connect this app again. Sign in with your email this time, so that it can keep all its permissions.",
        });
      } else {
        const next = v.parse(tokenResponseSchema, await response.json());
        expect(next.refresh_token).not.toBe(credential.refreshToken);
        expect(
          (
            await authenticateMcpRequest(next.access_token, {
              mode: "advanced",
              resolveApiKeySession: resolveMachineApiKeySession,
            })
          ).isOk(),
        ).toBe(true);
      }
      expect(before).toMatchObject({
        independentAt: history === "independent" ? expect.any(Date) : null,
      });
      expect((await readGrant())?.independentAt).toEqual(before?.independentAt);
    });
  }
  test("is published at the CLI's client id", async () => {
    const response = await serveInProcess(CLI_CLIENT_ID);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await response.json()).toEqual(
      structuredClone(buildCliClientMetadataDocument(CLI_CLIENT_ID)),
    );
  });

  test("signs the CLI in with every scope it asks for", async () => {
    const browser = await signInWithOrganization("cli-document@example.test");
    const signedIn = await cliLogin(browser);
    expect(signedIn.grantedScopes.split(" ")).toEqual(
      expect.arrayContaining(["stella:read", "stella:admin_read"]),
    );

    const details = await serveInProcess(
      new URL(
        `/api/auth/oauth2/consent-info?client_id=${encodeURIComponent(CLI_CLIENT_ID)}`,
        SERVER_URL,
      ),
      { headers: { cookie: browser.cookieHeader() } },
    );
    expect(details.status).toBe(200);
    expect(await details.json()).toMatchObject({
      clientIdHost: "stella-api.example.com",
      client: { type: "verified", brand: "stella_cli" },
    });
  });

  test("a client registering as the CLI, with its redirect, is an unverified app", async () => {
    const browser = await signInWithOrganization("cli-lookalike@example.test");
    const registration = await serveInProcess(
      new URL("/api/auth/oauth2/register", SERVER_URL),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...buildCliClientMetadataDocument(CLI_CLIENT_ID),
          client_id: undefined,
        }),
      },
    );
    expect(registration.status).toBe(201);
    const { client_id: clientId } = v.parse(
      v.looseObject({ client_id: v.string() }),
      await registration.json(),
    );
    expect(clientId).not.toBe(CLI_CLIENT_ID);

    const details = await serveInProcess(
      new URL(
        `/api/auth/oauth2/consent-info?client_id=${encodeURIComponent(clientId)}`,
        SERVER_URL,
      ),
      { headers: { cookie: browser.cookieHeader() } },
    );
    expect(details.status).toBe(200);
    expect(await details.json()).toMatchObject({
      client: {
        type: "unverified",
        name: buildCliClientMetadataDocument(CLI_CLIENT_ID).client_name,
      },
    });
  });

  test("the CLI's client id is refused a redirect outside its shape", async () => {
    const browser = await signInWithOrganization("cli-redirect@example.test");
    const authorize = new URL("/api/auth/oauth2/authorize", SERVER_URL);
    for (const [name, value] of Object.entries({
      response_type: "code",
      client_id: CLI_CLIENT_ID,
      redirect_uri: "https://connector.example/callback",
      code_challenge: sha256Base64Url("verifier".repeat(6)),
      code_challenge_method: "S256",
      state: "state",
      scope: "openid stella:read",
    })) {
      authorize.searchParams.set(name, value);
    }
    const refused = await serveInProcess(authorize, {
      headers: { accept: "application/json", cookie: browser.cookieHeader() },
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_redirect" });
  });
});

describe("stella mobile client document", () => {
  test("is published at the app's client id", async () => {
    const response = await serveInProcess(MOBILE_CLIENT_ID);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await response.json()).toEqual(
      structuredClone(buildMobileClientMetadataDocument(MOBILE_CLIENT_ID)),
    );
  });

  test("signs the app in for the REST API, which then lists the person's matters", async () => {
    const browser = await signInWithOrganization(
      "mobile-document@example.test",
    );
    const workspaceId = createSafeId<"workspace">();
    await rootDb.insert(workspaces).values({
      id: workspaceId,
      organizationId: toSafeId<"organization">(browser.organizationId),
      name: "Mobile matter",
      reference: workspaceId,
    });
    await rootDb
      .insert(workspaceMembers)
      .values({ workspaceId, userId: browser.userId });

    const signedIn = await mobileSignIn(browser);
    expect(signedIn.session).toMatchObject({
      clientId: MOBILE_CLIENT_ID,
      resource: `${PUBLIC_URL}/v1`,
    });

    const listed = await serveInProcess(new URL("/v1/workspaces", SERVER_URL), {
      headers: bearer(signedIn.access.token),
    });
    expect(listed.status).toBe(200);
    const body = v.parse(
      v.looseObject({
        workspaces: v.array(v.looseObject({ name: v.string() })),
      }),
      await listed.json(),
    );
    expect(body.workspaces.map(({ name }) => name)).toContain("Mobile matter");

    const details = await serveInProcess(
      new URL(
        `/api/auth/oauth2/consent-info?client_id=${encodeURIComponent(MOBILE_CLIENT_ID)}`,
        SERVER_URL,
      ),
      { headers: { cookie: browser.cookieHeader() } },
    );
    expect(await details.json()).toMatchObject({
      clientIdHost: "stella-api.example.com",
      client: { type: "verified", brand: "stella_ios" },
    });
  });

  test("the app asks whose text ends with a matter, then deletes it, as the person may", async () => {
    const AUTHOR = "Markéta Dvorská";
    const owner = await signInWithOrganization("mobile-delete@example.test");
    const organizationId = toSafeId<"organization">(owner.organizationId);
    const join = async (role: "member" | "external") => {
      const browser = await signInHuman(`mobile-delete-${role}@example.test`);
      await getAuth().api.addMember({
        body: { organizationId, userId: browser.userId, role },
        headers: owner.headers(),
      });
      await browser.setActiveOrganization(organizationId);
      return browser;
    };
    const outsideTheMatter = await join("member");
    const mayNotDelete = await join("external");
    const stranger = await signInWithOrganization(
      "mobile-delete-stranger@example.test",
    );

    const workspaceId = createSafeId<"workspace">();
    const entityId = createSafeId<"entity">();
    const versionId = createSafeId<"entityVersion">();
    await rootDb.transaction(async (tx) => {
      await tx.insert(workspaces).values({
        id: workspaceId,
        organizationId,
        name: "Harbour lease",
        reference: workspaceId,
        visibility: MATTER_VISIBILITY.assignedOnly,
      });
      await tx.insert(workspaceMembers).values([
        { workspaceId, userId: owner.userId },
        { workspaceId, userId: mayNotDelete.userId },
      ]);
    });
    await rootDb
      .insert(entities)
      .values({ id: entityId, workspaceId, kind: "document", name: "Lease" });
    await rootDb
      .insert(entityVersions)
      .values({ id: versionId, entityId, workspaceId, versionNumber: 1 });
    await rootDb
      .update(user)
      .set({ name: AUTHOR })
      .where(eq(user.id, outsideTheMatter.userId));
    await rootDb.insert(unsavedDocumentCopies).values({
      id: createSafeId<"unsavedDocumentCopy">(),
      workspaceId,
      entityId,
      sessionId: createSafeId<"desktopEditSession">(),
      propertyId: createSafeId<"property">(),
      // Written before its author left the matter.
      createdBy: outsideTheMatter.userId,
      fileName: "Lease.docx",
      revision: 1,
      format: "docx",
      fileId: createSafeId<"userFile">(),
      sizeBytes: 8,
      sha256Hex: "c".repeat(64),
    });

    const askAs = async (
      credential: Record<string, string>,
      ending: Record<string, unknown>,
    ) =>
      await serveInProcess(
        new URL(`/v1/entities/${workspaceId}/ending-text`, SERVER_URL),
        {
          method: "POST",
          headers: { ...credential, "content-type": "application/json" },
          body: JSON.stringify(ending),
        },
      );
    const ask = async (token: string) =>
      await askAs(bearer(token), { type: "matter" });
    const remove = async (token: string, confirmedUnsavedText?: string) =>
      await serveInProcess(
        new URL(`/v1/workspaces/${workspaceId}`, SERVER_URL),
        {
          method: "DELETE",
          headers: {
            ...bearer(token),
            ...(confirmedUnsavedText === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(confirmedUnsavedText === undefined
            ? {}
            : { body: JSON.stringify({ confirmedUnsavedText }) }),
        },
      );
    const matters = async () =>
      (
        await rootDb
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId))
      ).length;

    const { access } = await mobileSignIn(owner);
    const asked = await ask(access.token);
    expect(asked.status).toBe(200);
    const { endingText } = v.parse(
      v.object({
        endingText: v.looseObject({
          confirmation: v.pipe(v.string(), v.minLength(1)),
          lost: v.looseObject({ names: v.array(v.string()) }),
        }),
      }),
      await asked.json(),
    );
    expect(endingText.lost.names).toEqual([AUTHOR]);

    // Neither route opens without the scope, whoever the person is.
    const readOnly = await mobileSignIn(owner, [
      ...MOBILE_IDENTITY_SCOPES,
      "stella:read",
    ]);
    for (const response of [
      await ask(readOnly.access.token),
      await remove(readOnly.access.token, endingText.confirmation),
    ]) {
      expect(response.status).toBe(403);
      expect(response.headers.get("www-authenticate")).toBe(
        'Bearer error="insufficient_scope"',
      );
    }

    // Outside the matter nobody learns that it holds text, or whose.
    for (const browser of [outsideTheMatter, stranger]) {
      // db-await-in-loop: two people sign in one after the other.
      const { access: theirs } = await mobileSignIn(browser);
      for (const response of [
        await ask(theirs.token),
        await remove(theirs.token, endingText.confirmation),
      ]) {
        expect(response.status).toBe(404);
        const body = await response.text();
        expect(body).not.toContain(AUTHOR);
        expect(body).not.toContain("Lease");
      }
    }

    // On the matter, but without the right to delete: the question, about
    // anything in it, is refused like the deletion, in the browser as well.
    const { access: external } = await mobileSignIn(mayNotDelete);
    for (const credential of [
      bearer(external.token),
      { cookie: mayNotDelete.cookieHeader() },
    ]) {
      for (const ending of [
        { type: "matter" },
        { type: "items", entityIds: [entityId] },
        { type: "version", versionId },
      ]) {
        // db-await-in-loop: one request after the other, as a person asks.
        const response = await askAs(credential, ending);
        expect(response.status).toBe(403);
        expect(await response.text()).not.toContain(AUTHOR);
      }
    }
    expect((await remove(external.token, endingText.confirmation)).status).toBe(
      403,
    );
    expect(await matters()).toBe(1);

    expect((await remove(access.token)).status).toBe(409);
    expect(await matters()).toBe(1);
    expect((await remove(access.token, endingText.confirmation)).status).toBe(
      200,
    );
    expect(await matters()).toBe(0);
  });

  test("disconnecting the app ends REST access and its open event stream", async () => {
    const browser = await signInWithOrganization(
      "mobile-disconnect@example.test",
    );
    const signedIn = await mobileSignIn(browser);
    const token = signedIn.access.token;
    const resolve = async (accessToken: string) =>
      await resolveRequestAuth({
        request: new Request(`${SERVER_URL}/v1/workspaces`, {
          headers: bearer(accessToken),
        }),
        route: "/v1/workspaces",
        params: {},
        query: {},
        server: null,
        set: { headers: {} },
      });
    const admitted = await resolve(token);
    if (!admitted.ok) {
      expect.unreachable("The app must authenticate before disconnect");
    }
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelled = true;
      },
    });
    const response = sseResponse(
      source,
      memberSessionStreamBinding(admitted.value),
    );
    const reader =
      response.body?.getReader() ?? expect.unreachable("The stream has a body");
    await sweepBoundStreams(async () => new Set<string>());
    expect(cancelled).toBe(false);
    const connection = (
      await rootDb
        .select({ id: oauthConsent.id })
        .from(oauthConsent)
        .where(
          and(
            eq(oauthConsent.clientId, MOBILE_CLIENT_ID),
            eq(oauthConsent.userId, browser.userId),
            eq(oauthConsent.referenceId, browser.organizationId),
          ),
        )
        .limit(1)
    ).at(0);
    if (!connection) {
      expect.unreachable("The app must have a consent");
    }
    const disconnected = await serveInProcess(
      new URL(`/v1/me/oauth-connections/${connection.id}`, SERVER_URL),
      { method: "DELETE", headers: { cookie: browser.cookieHeader() } },
    );
    expect(disconnected.status).toBe(200);
    const refused = await serveInProcess(
      new URL("/v1/workspaces", SERVER_URL),
      { headers: bearer(token) },
    );
    expect(refused.status).toBe(401);
    await sweepBoundStreams(async () => new Set<string>());
    expect(cancelled).toBe(true);
    expect(await reader.read()).toMatchObject({ done: true });
  });

  test("organization-less user grants open no resource or event stream", async () => {
    const browser = await signInWithOrganization("mobile-scope@example.test");
    const signedIn = await mobileSignIn(browser);
    const { org_id: _organizationId, ...claims } = decodeJwt(
      signedIn.access.token,
    );
    const sign = async (audience: string) =>
      (
        await getAuth().api.signJWT({
          body: { payload: { ...claims, aud: audience } },
        })
      ).token;
    const mcpToken = await sign(getMcpResourceUrl());
    expect(
      (
        await authenticateMcpRequest(mcpToken, {
          resolveApiKeySession: resolveMachineApiKeySession,
        })
      ).isErr(),
    ).toBe(true);
    expect(
      (
        await authenticateLegalResolveToken(mcpToken, { mode: "default" })
      ).isErr(),
    ).toBe(true);
    const apiToken = await sign(apiOAuthResourceUrl(SERVER_URL));
    expect(
      (
        await serveInProcess(new URL("/v1/workspaces", SERVER_URL), {
          headers: bearer(apiToken),
        })
      ).status,
    ).toBe(401);
    const streamAdmission = await resolveRequestAuth({
      request: new Request(`${SERVER_URL}/v1/workspaces`, {
        headers: bearer(apiToken),
      }),
      route: "/v1/workspaces",
      params: {},
      query: {},
      server: null,
      set: { headers: {} },
    });
    expect(streamAdmission.ok).toBe(false);
  });

  test("the app's token opens no route it is not listed for, and no MCP audience", async () => {
    const browser = await signInWithOrganization("mobile-reach@example.test");
    const { access } = await mobileSignIn(browser);

    const unlisted = await serveInProcess(new URL("/v1/contacts", SERVER_URL), {
      headers: bearer(access.token),
    });
    expect(unlisted.status).toBe(403);
    expect(unlisted.headers.get("www-authenticate")).toBe(
      'Bearer error="insufficient_scope"',
    );

    const accountControl = await serveInProcess(
      new URL("/v1/me/oauth-connections", SERVER_URL),
      { headers: bearer(access.token) },
    );
    expect(accountControl.status).toBe(401);

    const mcp = await serveInProcess(new URL("/mcp", SERVER_URL), {
      method: "POST",
      headers: {
        ...bearer(access.token),
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(401);
  });

  test("a closed route or a refused request of the app is reported, a stranger's is not", async () => {
    const browser = await signInWithOrganization("mobile-report@example.test");
    const { access } = await mobileSignIn(browser);
    const analytics = installRecordingAnalytics();
    try {
      const contacts = async (token: string) =>
        await serveInProcess(new URL("/v1/contacts", SERVER_URL), {
          headers: bearer(token),
        });
      const badChat = async (token: string) =>
        await serveInProcess(new URL("/v1/chat", SERVER_URL), {
          method: "POST",
          headers: { ...bearer(token), "content-type": "application/json" },
          body: "{}",
        });
      expect((await contacts("not-a-token")).status).toBe(401);
      expect((await badChat("not-a-token")).status).toBe(401);
      const fromBrowser = await serveInProcess(
        new URL("/v1/chat", SERVER_URL),
        {
          method: "POST",
          headers: {
            cookie: browser.cookieHeader(),
            "content-type": "application/json",
          },
          body: "{}",
        },
      );
      expect(fromBrowser.status).toBe(422);
      expect(analytics.exceptions()).toEqual([]);

      expect((await contacts(access.token)).status).toBe(403);
      expect((await badChat(access.token)).status).toBe(422);
      expect(
        analytics
          .exceptions()
          .map(({ properties }) => properties.$exception_type),
      ).toEqual(["NativeAppRouteClosedError", "NativeAppRequestRefusedError"]);
    } finally {
      analytics.restore();
    }
  });

  test("the app's token sets the person's own notification preferences, which an agent's token cannot", async () => {
    const browser = await signInWithOrganization("mobile-notify@example.test");
    const colleague = await signInWithOrganization(
      "mobile-notify-colleague@example.test",
    );
    const { access } = await mobileSignIn(browser);
    const preferencesUrl = new URL(
      "/v1/me/notification-preferences",
      SERVER_URL,
    );
    const change = JSON.stringify({
      kind: "mention",
      channel: "email",
      enabled: false,
    });

    const saved = await serveInProcess(preferencesUrl, {
      method: "PATCH",
      headers: {
        ...bearer(access.token),
        "content-type": "application/json",
      },
      body: change,
    });
    expect(saved.status).toBe(200);

    const read = await serveInProcess(preferencesUrl, {
      headers: bearer(access.token),
    });
    expect(read.status).toBe(200);
    const mentionEmail = v.parse(
      v.looseObject({
        preferences: v.looseObject({
          mention: v.looseObject({ email: v.boolean() }),
        }),
      }),
      await read.json(),
    ).preferences.mention.email;
    expect(mentionEmail).toBe(false);
    const stored = await readNotificationOverrides(rootDb, [
      toSafeId<"user">(browser.userId),
      toSafeId<"user">(colleague.userId),
    ]);
    // Only the caller's own row changed.
    expect({
      caller: stored.get(browser.userId),
      colleague: stored.get(colleague.userId) ?? {},
    }).toEqual({ caller: { mention: { email: false } }, colleague: {} });

    const cli = await cliLogin(browser);
    expect(cli.hasRefreshToken).toBe(true);
    const credentials = await readCredentialFile(configDirs.at(-1) ?? "");
    const agentToken = credentials.credentials.at(0)?.accessToken ?? "";
    const refused = await serveInProcess(preferencesUrl, {
      method: "PATCH",
      headers: { ...bearer(agentToken), "content-type": "application/json" },
      body: JSON.stringify({
        kind: "mention",
        channel: "email",
        enabled: true,
      }),
    });
    expect(refused.status).toBe(401);
    expect(
      (
        await readNotificationOverrides(rootDb, [
          toSafeId<"user">(browser.userId),
        ])
      ).get(browser.userId),
    ).toEqual({ mention: { email: false } });
  });

  test("the app's token sends a file with a message only with the chat scope", async () => {
    const browser = await signInWithOrganization(
      "mobile-chat-file@example.test",
    );
    const threadId = createSafeId<"chatThread">();
    const messageId = createSafeId<"chatMessage">();
    const runId = Bun.randomUUIDv7();
    // The envelope the app sends; the file is of a kind chat never takes.
    const forwarded = {
      threadId,
      runId,
      sendMode: "rawOverride",
      message: {
        id: messageId,
        role: "user",
        parts: [
          { type: "text", content: "What does this say?" },
          {
            type: "document",
            source: {
              type: "url",
              value: `data:application/x-msdownload;base64,${btoa("MZ")}`,
              mimeType: "application/x-msdownload",
            },
            metadata: { filename: "setup.exe" },
          },
        ],
      },
    };
    const send = async (token: string) =>
      await serveInProcess(new URL("/v1/chat", SERVER_URL), {
        method: "POST",
        headers: {
          ...bearer(token),
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          threadId,
          runId,
          state: {},
          messages: [{ id: messageId, role: "user", content: "" }],
          tools: [],
          context: [],
          forwardedProps: forwarded,
          data: forwarded,
        }),
      });

    const withoutChat = await mobileSignIn(
      browser,
      MOBILE_SCOPES.filter((scope) => scope !== "stella:chat"),
    );
    const refused = await send(withoutChat.access.token);
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toBe(
      'Bearer error="insufficient_scope"',
    );

    // With the scope the chat handler takes the request and refuses the
    // file as it refuses a browser session's: before the thread exists or a
    // model runs. The scripted model makes the deployment's AI available, so
    // the refusal is the attachment check's; the thread is scripted with no
    // run, so a model call on it would be recorded.
    const { access } = await mobileSignIn(browser);
    const provider = installScriptedProvider({ testState });
    try {
      provider.script(threadId);
      const refusedFile = await send(access.token);
      expect(refusedFile.status).toBe(400);
      expect(refusedFile.headers.get("www-authenticate")).toBeNull();
      expect(await refusedFile.json()).toEqual({
        message: "Unsupported chat attachment type",
      });
      expect(provider.takeRequests(threadId)).toEqual([]);
      expect(provider.takeFindings(threadId)).toEqual({
        changedToolResults: [],
        unconsumedScripts: [],
        unscriptedCalls: [],
        offerMismatches: [],
      });
    } finally {
      provider.restore();
    }
  });

  test("the app's search finds the person's chats only with the chat scope", async () => {
    const browser = await signInWithOrganization("mobile-search@example.test");
    const threadId = createSafeId<"chatThread">();
    await rootDb.insert(chatThreads).values({
      id: threadId,
      organizationId: toSafeId<"organization">(browser.organizationId),
      userId: toSafeId<"user">(browser.userId),
      title: "Lease renewal",
    });
    await rootDb.insert(chatMessages).values({
      id: createSafeId<"chatMessage">(),
      threadId,
      userId: toSafeId<"user">(browser.userId),
      role: "user",
      content: toPersistedChatMessageContentV3({
        data: [{ content: "Summarize the lease renewal terms", type: "text" }],
      }),
    });
    await upsertChatThreadSearchDocument(threadId);
    const searchChats = async (token: string) => {
      const response = await serveInProcess(new URL("/v1/search", SERVER_URL), {
        method: "POST",
        headers: { ...bearer(token), "content-type": "application/json" },
        // Browsing by type alone needs no text-search configuration here.
        body: JSON.stringify({
          query: "",
          types: ["chat"],
          workspaceIds: [],
          kinds: [],
          editedByUserIds: [],
          mimeTypes: [],
        }),
      });
      expect(response.status).toBe(200);
      return v.parse(
        v.looseObject({ hits: v.array(v.looseObject({ id: v.string() })) }),
        await response.json(),
      ).hits;
    };

    const readOnly = await mobileSignIn(browser, [
      ...MOBILE_IDENTITY_SCOPES,
      "stella:read",
    ]);
    expect(await searchChats(readOnly.access.token)).toEqual([]);

    const { access } = await mobileSignIn(browser);
    expect(await searchChats(access.token)).toMatchObject([
      { id: `chat:${threadId}`, type: "chat" },
    ]);
  });

  test("no client but the app is granted the REST API", async () => {
    const browser = await signInWithOrganization(
      "cli-api-resource@example.test",
    );
    const authorize = new URL("/api/auth/oauth2/authorize", SERVER_URL);
    for (const [name, value] of Object.entries({
      response_type: "code",
      client_id: CLI_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:43123/callback",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      state: "third-party-state",
      resource: `${PUBLIC_URL}/v1`,
      scope: "openid stella:read",
    })) {
      authorize.searchParams.set(name, value);
    }
    const response = await serveInProcess(authorize, {
      headers: { accept: "application/json", cookie: browser.cookieHeader() },
    });
    const body: unknown = await response.json();
    const redirect = v.safeParse(redirectSchema, body);
    const redirectedTo = redirect.success ? new URL(redirect.output.url) : null;
    // Refused at the authorization step: no consent page, no code.
    expect({
      status: response.status,
      error: redirectedTo?.searchParams.get("error") ?? null,
      consent: redirectedTo?.pathname.includes("consent") ?? false,
    }).toMatchObject({ consent: false });
    expect(
      response.status >= 400 ||
        redirectedTo?.searchParams.get("error") === "invalid_target",
    ).toBe(true);
  });

  test("a token minted for MCP does not open the REST API", async () => {
    const browser = await signInWithOrganization("cli-on-rest@example.test");
    const cli = await cliLogin(browser);
    expect(cli.hasRefreshToken).toBe(true);
    const stored = await readCredentialFile(configDirs.at(-1) ?? "");
    const token = stored.credentials.at(0)?.accessToken ?? "";
    expect(token).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/u);

    const listed = await serveInProcess(new URL("/v1/workspaces", SERVER_URL), {
      headers: bearer(token),
    });
    expect(listed.status).toBe(401);
    expect(listed.headers.get("www-authenticate")).toBe(
      'Bearer error="invalid_token"',
    );
  });

  test("the app's session refreshes and rotates its refresh token", async () => {
    const browser = await signInWithOrganization("mobile-refresh@example.test");
    const signedIn = await mobileSignIn(browser);
    const refreshed = await requestTokens(signedIn.session.tokenEndpoint, {
      grant_type: "refresh_token",
      client_id: signedIn.session.clientId,
      refresh_token: signedIn.session.refreshToken,
      resource: signedIn.session.resource,
    });
    expect(refreshed.access_token).not.toBe(signedIn.access.token);
    expect(refreshed.refresh_token).not.toBe(signedIn.session.refreshToken);

    const listed = await serveInProcess(new URL("/v1/workspaces", SERVER_URL), {
      headers: bearer(refreshed.access_token),
    });
    expect(listed.status).toBe(200);
  });
});
