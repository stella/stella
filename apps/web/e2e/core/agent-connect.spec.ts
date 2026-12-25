import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { apiGet } from "../helpers/api";
import { callMcpTool, refusedMcpTool } from "../helpers/mcp";
import { openMcpClient } from "../helpers/mcp-client";
import { test } from "../helpers/own-organization-test";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type OAuthConnections = ApiOk<"v1/me/oauth-connections", "get">;
type MatterTasks = ApiOk<"v1/tasks", "get">;

const TASK_NAME = "Prepare closing checklist";

const toolRefusalSchema = v.object({
  error: v.object({ code: v.string() }),
});

test(
  "authorizing an agent through consent, calling MCP with narrowed and full scopes, and revoking access",
  { tag: CORE_WORKFLOW.agentConnect },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const matter = await createTestWorkspace(request, "agent-connect-matter");
    const client = await openMcpClient({ page, request });
    const { authorize: authorizeClient, request: cliRequest } = client;

    try {
      // Interruption: fewer rights chosen (read-only scope cannot create a task).
      const readOnlyName = `Read-only CLI ${randomUUID().slice(0, 8)}`;
      const readOnly = await authorizeClient({
        clientName: readOnlyName,
        scopes: "openid profile stella:read",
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

      // Full rights: authorize a client with read + matters_write and create a task via MCP.
      const fullClientName = `Matter CLI ${randomUUID().slice(0, 8)}`;
      const fullClient = await authorizeClient({
        clientName: fullClientName,
        scopes: "openid profile stella:read stella:matters_write",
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
        .getByRole("button", { name: "Disconnect", exact: true })
        .click(ready);
      const confirmDialog = page.getByRole("dialog", {
        name: `Disconnect ${fullClientName}?`,
        exact: true,
      });
      await expect(confirmDialog).toBeVisible(ready);
      await confirmDialog
        .getByRole("button", { name: "Disconnect", exact: true })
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
      await client.close();
    }
  },
);
