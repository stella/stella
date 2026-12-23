import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import * as v from "valibot";

import { sha256Base64Url } from "@stll/sha256/node";

import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type OAuthConnections = ApiOk<"v1/me/oauth-connections", "get">;
type MatterTasks = ApiOk<"v1/tasks", "get">;

const AUTH_BASE_URL = `${E2E_API_ORIGIN}/api/auth`;
const MCP_URL = `${E2E_API_ORIGIN}/mcp`;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const TASK_NAME = "Prepare closing checklist";

const registrationSchema = v.object({
  client_id: v.pipe(v.string(), v.nonEmpty()),
});

const tokenResponseSchema = v.object({
  access_token: v.pipe(v.string(), v.nonEmpty()),
});

const mcpToolResultSchema = v.object({
  result: v.optional(
    v.object({
      isError: v.optional(v.boolean()),
      content: v.optional(v.array(v.object({ text: v.optional(v.string()) }))),
    }),
  ),
  error: v.optional(v.unknown()),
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
    server.listen(0, "127.0.0.1", () => resolve());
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

    const callMcp = async ({
      accessToken,
      id,
      name,
      args,
    }: {
      accessToken: string;
      id: number;
      name: string;
      args: Record<string, unknown>;
    }) =>
      await request.post(MCP_URL, {
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          "mcp-method": "tools/call",
          "mcp-name": name,
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        },
        data: {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name,
            arguments: args,
          },
        },
      });

    const authorizeClient = async ({
      clientName,
      scopes,
    }: {
      clientName: string;
      scopes: string;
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
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("scope", scopes);
      authorizeUrl.searchParams.set("state", state);

      const codePromise = callback.waitForCode(state);
      await page.goto(authorizeUrl.toString(), { waitUntil: "commit" });
      await expect(
        page.getByRole("heading", { name: `Connect ${clientName} to stella` }),
      ).toBeVisible(ready);
      await page
        .getByRole("button", { name: "Allow", exact: true })
        .click(ready);

      const { code } = await codePromise;
      const tokenResponse = await request.post(
        `${AUTH_BASE_URL}/oauth2/token`,
        {
          form: {
            grant_type: "authorization_code",
            code,
            redirect_uri: callback.redirectUri,
            client_id: clientId,
            code_verifier: verifier,
          },
        },
      );
      expect(tokenResponse.ok(), await tokenResponse.text()).toBe(true);
      const { access_token: accessToken } = v.parse(
        tokenResponseSchema,
        await tokenResponse.json(),
      );
      return { accessToken, clientId };
    };

    try {
      // Interruption: fewer rights chosen (read-only scope cannot create a task).
      const readOnlyName = `Read-only CLI ${randomUUID().slice(0, 8)}`;
      const readOnly = await authorizeClient({
        clientName: readOnlyName,
        scopes: "openid profile stella:read",
      });
      const readTasksResponse = await callMcp({
        accessToken: readOnly.accessToken,
        id: 1,
        name: "list_tasks",
        args: { matter_id: matter.id },
      });
      expect(readTasksResponse.status()).toBe(200);
      const readTasksBody = v.parse(
        mcpToolResultSchema,
        await readTasksResponse.json(),
      );
      expect(readTasksBody.error).toBeUndefined();
      expect(readTasksBody.result?.isError).not.toBe(true);
      const readOnlyWriteResponse = await callMcp({
        accessToken: readOnly.accessToken,
        id: 2,
        name: "write_capability",
        args: {
          capability: "tasks.create",
          input: {
            params: { matterId: matter.id },
            body: { name: "Should be refused without write scope" },
          },
        },
      });
      const readOnlyWriteBody = v.parse(
        mcpToolResultSchema,
        await readOnlyWriteResponse.json(),
      );
      expect(
        readOnlyWriteBody.error !== undefined ||
          readOnlyWriteBody.result?.isError === true,
      ).toBe(true);

      // Full rights: authorize a client with read + matters_write and create a task via MCP.
      const fullClientName = `Matter CLI ${randomUUID().slice(0, 8)}`;
      const fullClient = await authorizeClient({
        clientName: fullClientName,
        scopes: "openid profile stella:read stella:matters_write",
      });
      const createTaskResponse = await callMcp({
        accessToken: fullClient.accessToken,
        id: 3,
        name: "write_capability",
        args: {
          capability: "tasks.create",
          input: {
            params: { matterId: matter.id },
            body: { name: TASK_NAME },
          },
        },
      });
      expect(createTaskResponse.status()).toBe(200);
      const createTaskBody = v.parse(
        mcpToolResultSchema,
        await createTaskResponse.json(),
      );
      expect(createTaskBody.error).toBeUndefined();
      expect(createTaskBody.result?.isError).not.toBe(true);

      // Verify the MCP-created task appears on screen after reload and via independent API read.
      await page.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
      await expect(page.getByText(TASK_NAME)).toBeVisible(ready);
      await page.reload({ waitUntil: "commit" });
      await expect(page.getByText(TASK_NAME)).toBeVisible(ready);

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
        .getByRole("button", { name: "Disconnect", exact: true })
        .click(ready);
      const confirmDialog = page.getByRole("dialog");
      await expect(confirmDialog).toBeVisible(ready);
      await confirmDialog
        .getByRole("button", { name: "Disconnect", exact: true })
        .click(ready);
      await expect(confirmDialog).toBeHidden(ready);
      await expect(appRow).toHaveCount(0, ready);

      // Reload connections page, wait for the list to render, and verify revocation.
      await page.reload({ waitUntil: "commit" });
      await expect(page.getByText(readOnlyName)).toBeVisible(ready);
      await expect(page.getByText(fullClientName)).toHaveCount(0);

      const remaining = await apiGet<OAuthConnections>(
        request,
        "/me/oauth-connections",
      );
      expect(
        remaining.connections.some(
          ({ clientId }) => clientId === fullClient.clientId,
        ),
      ).toBe(false);

      const revokedMcpResponse = await callMcp({
        accessToken: fullClient.accessToken,
        id: 4,
        name: "list_tasks",
        args: { matter_id: matter.id },
      });
      expect(revokedMcpResponse.status()).toBe(401);
    } finally {
      await callback.close();
    }
  },
);
