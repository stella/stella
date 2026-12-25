import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { MCP_DEFAULT_RESOURCE_SCOPES } from "@stll/api-contract/mcp";
import {
  MCP_WEB_HANDOFF_TOOL_NAME,
  mcpWebHandoffLinkOutputSchema,
} from "@stll/api-contract/mcp-web-handoff";
import { escapeRegExp } from "@stll/text-normalize";

import { apiGet } from "../helpers/api";
import { enterMailedCode, requestCode } from "../helpers/auth-pages";
import { e2eEnv } from "../helpers/env";
import { callMcpTool } from "../helpers/mcp";
import { openMcpClient } from "../helpers/mcp-client";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { nameSignedInUser } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const COLLEAGUE = "Irena Kalina";
const QUESTION = "Which notice period does the warehouse lease set?";

type ThreadShares = ApiOk<"v1/chat/threads/:threadId/shares", "get">;

test(
  "a link from an assistant opens one page, and sharing from there asks for a sign-in",
  { tag: CORE_WORKFLOW.linkedPage },
  async ({
    browser,
    browserErrors,
    colleague,
    ownOrganization: { email },
    page,
    request,
  }) => {
    await nameSignedInUser(colleague.api, COLLEAGUE);
    await page.goto("/chat", { waitUntil: "commit" });
    await page
      .getByRole("textbox", { name: /type your question/iu })
      .fill(QUESTION, ready);
    await page.getByRole("button", { name: "Send message" }).click(ready);
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/u, ready);
    const chat = new URL(page.url()).pathname;
    await expect(
      page.getByRole("log").getByRole("button", { name: "Retry" }),
    ).toBeVisible(ready);
    const shares = async () =>
      (
        await apiGet<ThreadShares>(
          request,
          `/chat/threads/${chat.slice(6)}/shares`,
        )
      ).participants;

    const client = await openMcpClient({ page, request });
    const device = await openBrowserOf({ api: null, browser, browserErrors });
    const stopWatching = watchColleague(device.context);
    const other = device.page;
    try {
      const { accessToken } = await client.authorize({
        clientName: `Assistant ${randomUUID().slice(0, 8)}`,
        scopes: ["openid", "profile", ...MCP_DEFAULT_RESOURCE_SCOPES].join(" "),
      });
      const { structuredContent } = await callMcpTool(client.request, {
        accessToken,
        name: MCP_WEB_HANDOFF_TOOL_NAME,
        args: { url: new URL(chat, e2eEnv.webOrigin).href },
      });
      const { url: link } = v.parse(
        mcpWebHandoffLinkOutputSchema,
        structuredContent,
      );
      expect(link).toContain("#sh=");

      // Left at the question whose account it is, the link still opens.
      const confirm = other.getByRole("button", {
        name: "Confirm",
        exact: true,
      });
      await other.goto(link, { waitUntil: "commit" });
      await expect(
        other.getByText(
          new RegExp(`Continue as ${escapeRegExp(email)} in `, "u"),
        ),
      ).toBeVisible(ready);
      await other.reload({ waitUntil: "commit" });
      await expect(
        other.getByRole("textbox", { name: "Email", exact: true }),
      ).toBeVisible(ready);
      await other.goto(link, { waitUntil: "commit" });
      await confirm.click(ready);
      await expect(
        other.getByRole("log").getByText(QUESTION),
        "the link opens the chat it names",
      ).toBeVisible(ready);
      expect(new URL(other.url()).hash).toBe("");

      // The link worked once: a second browser is asked to sign in.
      const second = await openBrowserOf({ api: null, browser, browserErrors });
      try {
        await second.page.goto(link, { waitUntil: "commit" });
        await expect(
          second.page.getByRole("textbox", { name: "Email", exact: true }),
          "a used link opens nothing",
        ).toBeVisible(ready);
      } finally {
        await second.close();
      }

      // Nor does the link let anybody connect an agent. The refusal comes
      // before the code is looked up, so any code will do.
      const askedAgain = other.getByText(
        "Sign in again to continue with this action.",
        { exact: true },
      );
      await other.goto("/agent-claim?user_code=BCDF-GHJK", {
        waitUntil: "commit",
      });
      await other
        .getByRole("button", { name: "Approve", exact: true })
        .click(ready);
      await expect(
        askedAgain,
        "approving an agent asks for a sign-in",
      ).toBeVisible(ready);
      await other.goto(chat, { waitUntil: "commit" });

      // Sharing needs the person's own sign-in; the refused try shares nothing.
      const dialog = other.getByRole("dialog", { name: "Share this chat" });
      const share = async () => {
        await other
          .getByRole("button", { name: "Share", exact: true })
          .click(ready);
        const picker = dialog.getByRole("combobox", {
          name: "Add a colleague",
        });
        await picker.click(ready);
        await picker.fill(COLLEAGUE);
        await other.getByRole("option", { name: COLLEAGUE }).click(ready);
        await dialog
          .getByRole("button", { name: "Share", exact: true })
          .click(ready);
        await other
          .getByRole("dialog", { name: "Share the whole chat?" })
          .getByRole("button", { name: "Share", exact: true })
          .click(ready);
      };
      await share();
      await expect(
        askedAgain,
        "sharing from the linked page asks for a sign-in",
      ).toBeVisible(ready);
      expect(await shares()).toEqual([]);

      await other
        .getByRole("button", { name: "Sign in", exact: true })
        .click(ready);
      await expect(other).toHaveURL(
        ({ pathname }) => pathname === "/auth/reauth",
        ready,
      );
      await requestCode(other, email);
      await enterMailedCode(other, email);
      await expect(other).toHaveURL(({ pathname }) => pathname === chat, ready);
      await share();
      await expect(dialog.getByText(COLLEAGUE, { exact: true })).toBeVisible(
        ready,
      );
      await other.reload({ waitUntil: "commit" });
      await expect(
        other.getByRole("button", { name: "Shared", exact: true }),
      ).toBeVisible(ready);
      expect(await shares()).toEqual([
        expect.objectContaining({ userId: colleague.userId, role: "view" }),
      ]);
    } finally {
      stopWatching();
      await device.close();
      await client.close();
    }
  },
);
