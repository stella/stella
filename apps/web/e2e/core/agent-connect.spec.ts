import { request as playwrightRequest } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import * as v from "valibot";

import { sha256Base64Url } from "@stll/sha256/node";

import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { callMcpTool, refusedMcpTool } from "../helpers/mcp";
import { test } from "../helpers/own-organization-test";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type OAuthConnections = ApiOk<"v1/me/oauth-connections", "get">;
type MatterTasks = ApiOk<"v1/tasks", "get">;

const AUTH_BASE_URL = `${E2E_API_ORIGIN}/api/auth`;
const TASK_NAME = "Prepare closing checklist";

const registrationSchema = v.object({
  client_id: v.pipe(v.string(), v.nonEmpty()),
});

const toolRefusalSchema = v.object({
  error: v.object({ code: v.string() }),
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

test(
  "authorizing an agent through consent, calling MCP with narrowed and full scopes, and revoking access",
  { tag: CORE_WORKFLOW.agentConnect },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const matter = await createTestWorkspace(request, "agent-connect-matter");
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

    const scopes = "openid profile stella:read stella:matters_write";
    const authorizeClient = async ({
      changes,
      clientName,
    }: {
      /** Whether the person switches changing on, which starts off. */
      changes: "left_off" | "switched_on";
      clientName: string;
    }) => {
      const regResponse = await request.post(
        `${AUTH_BASE_URL}/oauth2/register`,
        {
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
        },
      );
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
        page.getByRole("heading", {
          name: `Connect \u2068${clientName}\u2069 to stella`,
        }),
      ).toBeVisible(ready);
      const change = page.getByRole("switch", { name: "Can change" });
      await expect(change).not.toBeChecked(ready);
      if (changes === "switched_on") {
        await change.click(ready);
        await expect(change).toBeChecked(ready);
      }
      await page
        .getByRole("button", { name: "Allow", exact: true })
        .click(ready);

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

    try {
      // Interruption: the app asks to change things and the person leaves that
      // off, so it cannot create a task.
      const readOnlyName = `Read-only CLI ${randomUUID().slice(0, 8)}`;
      const readOnly = await authorizeClient({
        changes: "left_off",
        clientName: readOnlyName,
      });
      await callMcpTool(cliRequest, {
        accessToken: readOnly.accessToken,
        name: "list_tasks",
        args: { matter_id: matter.id },
      });
      const refusedWrite = await refusedMcpTool(cliRequest, {
        accessToken: readOnly.accessToken,
        name: "save_task",
        args: {
          matter_id: matter.id,
          name: "Should be refused without write scope",
        },
      });
      expect(
        v.parse(toolRefusalSchema, JSON.parse(refusedWrite.text)).error.code,
      ).toBe("missing_scope");

      // Full rights: the person switches changing on, and the app creates a task via MCP.
      const fullClientName = `Matter CLI ${randomUUID().slice(0, 8)}`;
      const fullClient = await authorizeClient({
        changes: "switched_on",
        clientName: fullClientName,
      });
      await callMcpTool(cliRequest, {
        accessToken: fullClient.accessToken,
        name: "save_task",
        args: {
          matter_id: matter.id,
          name: TASK_NAME,
        },
      });

      // Verify the MCP-created task appears on screen after reload and via independent API read.
      await page.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
      const main = page.getByRole("main");
      const taskButton = main.getByRole("button", {
        name: TASK_NAME,
        exact: true,
      });
      await expect(taskButton).toBeVisible(ready);
      await page.reload({ waitUntil: "commit" });
      await expect(taskButton).toBeVisible(ready);

      const storedTasks = await apiGet<MatterTasks>(
        request,
        `/tasks?assignee=any&openOnly=false&matterId=${matter.id}`,
      );
      expect(storedTasks.items.map(({ name }) => name)).toEqual([TASK_NAME]);

      // Revoke the full-rights client from Account Connections settings.
      await page.goto("/settings/account/connections", { waitUntil: "commit" });
      const appRow = page
        .getByRole("listitem")
        .filter({ hasText: fullClientName });
      await expect(appRow).toBeVisible(ready);
      await appRow
        .getByRole("button", { name: "Remove access", exact: true })
        .click(ready);
      const confirmDialog = page.getByRole("dialog", {
        name: `Remove this connection to ${fullClientName}?`,
        exact: true,
      });
      await expect(confirmDialog).toBeVisible(ready);
      await confirmDialog
        .getByRole("button", { name: "Remove access", exact: true })
        .click(ready);
      await expect(confirmDialog).toBeHidden(ready);
      await expect(appRow, "the disconnected app leaves the list").toHaveCount(
        0,
        ready,
      );

      // Reload connections page, wait for the list to render, and verify revocation.
      await page.reload({ waitUntil: "commit" });
      await expect(page.getByText(readOnlyName)).toBeVisible(ready);
      await expect(page.getByText(fullClientName)).toHaveCount(0);

      const remaining = await apiGet<OAuthConnections>(
        request,
        "/me/oauth-connections",
      );
      expect(remaining.connections.map(({ clientId }) => clientId)).toEqual([
        readOnly.clientId,
      ]);

      const revoked = await refusedMcpTool(cliRequest, {
        accessToken: fullClient.accessToken,
        name: "list_tasks",
        args: { matter_id: matter.id },
      });
      expectRefused({
        call: "the disconnected agent's next call",
        answer: { status: revoked.status, body: revoked.text },
        status: 401,
      });
    } finally {
      await cliRequest.dispose();
      await callback.close();
    }
  },
);
