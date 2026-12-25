import {
  type APIRequestContext,
  expect,
  type Page,
  request as playwrightRequest,
} from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import * as v from "valibot";

import { sha256Base64Url } from "@stll/sha256/node";

import { E2E_API_ORIGIN } from "./api";
import { e2eEnv } from "./env";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

const AUTH_BASE_URL = `${E2E_API_ORIGIN}/api/auth`;

const registrationSchema = v.object({
  client_id: v.pipe(v.string(), v.nonEmpty()),
});

const tokenResponseSchema = v.object({
  access_token: v.pipe(v.string(), v.nonEmpty()),
});

const authServerMetadataSchema = v.object({
  token_endpoint: v.pipe(v.string(), v.url()),
});

const protectedResourceMetadataSchema = v.object({
  resource: v.pipe(v.string(), v.url()),
});

const startLoopbackCallbackServer = async () => {
  const captured = new Map<string, { code: string; state: string }>();
  const waiters = new Map<
    string,
    (value: { code: string; state: string }) => void
  >();

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const code = reqUrl.searchParams.get("code");
    const state = reqUrl.searchParams.get("state");
    if (code && state) {
      const result = { code, state };
      const waiter = waiters.get(state);
      if (waiter) {
        waiters.delete(state);
        waiter(result);
      } else {
        captured.set(state, result);
      }
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><title>Connected</title><p>Authorization received</p>",
    );
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  const port =
    typeof address === "object" && address !== null
      ? address.port
      : panic("Loopback server did not bind a port");

  return {
    redirectUri: `http://127.0.0.1:${String(port)}/callback`,
    waitForCode: async (state: string) => {
      const existing = captured.get(state);
      if (existing) {
        captured.delete(state);
        return existing;
      }
      return await new Promise<{ code: string; state: string }>((resolve) => {
        waiters.set(state, resolve);
      });
    },
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
};

type OpenMcpClientOptions = {
  /** The browser in which the person allows the client. */
  page: Page;
  request: APIRequestContext;
};

/**
 * An assistant or CLI outside the browser. `authorize` connects it through the
 * consent page, and `request` sends its own calls, without a session.
 */
export const openMcpClient = async ({
  page,
  request,
}: OpenMcpClientOptions) => {
  const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
  const callback = await startLoopbackCallbackServer();
  // A real CLI or agent holds no browser session cookies and sends no Origin.
  // Pass an empty storageState explicitly so Playwright does not inherit the project's session cookies.
  const cliRequest = await playwrightRequest.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const metadataResponse = await cliRequest.get(
    `${E2E_API_ORIGIN}/.well-known/oauth-authorization-server`,
  );
  expect(metadataResponse.ok(), await metadataResponse.text()).toBe(true);
  const { token_endpoint: tokenEndpoint } = v.parse(
    authServerMetadataSchema,
    await metadataResponse.json(),
  );
  const resourceMetadataResponse = await cliRequest.get(
    `${E2E_API_ORIGIN}/.well-known/oauth-protected-resource`,
  );
  expect(
    resourceMetadataResponse.ok(),
    await resourceMetadataResponse.text(),
  ).toBe(true);
  const { resource: mcpResource } = v.parse(
    protectedResourceMetadataSchema,
    await resourceMetadataResponse.json(),
  );

  const authorizeClient = async ({
    clientName,
    scopes,
  }: {
    clientName: string;
    scopes: string;
  }) => {
    const regResponse = await request.post(`${AUTH_BASE_URL}/oauth2/register`, {
      headers: { origin: e2eEnv.webOrigin },
      data: {
        application_type: "native",
        client_name: clientName,
        grant_types: ["authorization_code"],
        redirect_uris: [callback.redirectUri],
        require_pkce: true,
        response_types: ["code"],
        scope: scopes,
        token_endpoint_auth_method: "none",
      },
    });
    expect(regResponse.ok(), await regResponse.text()).toBe(true);
    const { client_id: clientId } = v.parse(
      registrationSchema,
      await regResponse.json(),
    );

    const state = `state-${randomUUID().replaceAll("-", "")}`;
    const verifier = `verifier-${randomUUID().replaceAll("-", "")}`;
    const challenge = sha256Base64Url(verifier);
    const authorizeUrl = new URL(`${AUTH_BASE_URL}/oauth2/authorize`);
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("redirect_uri", callback.redirectUri);
    authorizeUrl.searchParams.set("resource", mcpResource);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("scope", scopes);
    authorizeUrl.searchParams.set("state", state);

    const codePromise = callback.waitForCode(state);
    await page.goto(authorizeUrl.toString(), { waitUntil: "commit" });
    await expect(
      page.getByRole("heading", { name: `Connect ${clientName} to stella` }),
    ).toBeVisible(ready);
    await page.getByRole("button", { name: "Allow", exact: true }).click(ready);

    const { code } = await codePromise;
    const tokenResponse = await cliRequest.post(tokenEndpoint, {
      form: {
        grant_type: "authorization_code",
        code,
        redirect_uri: callback.redirectUri,
        resource: mcpResource,
        client_id: clientId,
        code_verifier: verifier,
      },
    });
    expect(tokenResponse.ok(), await tokenResponse.text()).toBe(true);
    const { access_token: accessToken } = v.parse(
      tokenResponseSchema,
      await tokenResponse.json(),
    );
    return { accessToken, clientId };
  };

  return {
    authorize: authorizeClient,
    request: cliRequest,
    close: async () => {
      await cliRequest.dispose();
      await callback.close();
    },
  };
};
