import {
  type APIRequestContext,
  type Page,
  request as playwrightRequest,
} from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { API_REQUEST_TIMEOUT_MS, E2E_API_ORIGIN } from "../helpers/api";
import { loseFirstReply } from "../helpers/lost-reply";
import { readMcpTool, refusedMcpTool } from "../helpers/mcp";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const CONFIRM = "/agent/identity/confirm";
const NOT_FOUND =
  "We couldn't find a pending request for that code. Check the code and try again.";

const requestedSchema = v.object({
  claim_token: v.string(),
  claim: v.object({
    user_code: v.string(),
    verification_uri_complete: v.pipe(v.string(), v.url()),
    interval: v.number(),
  }),
});
const tokenAnswerSchema = v.union([
  v.object({ access_token: v.string(), scope: v.string() }),
  v.object({ error: v.string() }),
]);
const refusalSchema = v.object({ error: v.object({ code: v.string() }) });

/** An agent outside the browser asks to act for the person with this email. */
const askForAccess = async (agent: APIRequestContext, email: string) => {
  const response = await agent.post(`${E2E_API_ORIGIN}/agent/identity`, {
    data: { type: "service_auth", login_hint: email },
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return v.parse(requestedSchema, await response.json());
};

const askForToken = async (agent: APIRequestContext, claimToken: string) => {
  const response = await agent.post(`${E2E_API_ORIGIN}/agent/token`, {
    data: {
      grant_type: "urn:workos:agent-auth:grant-type:claim",
      claim_token: claimToken,
    },
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  return v.parse(tokenAnswerSchema, await response.json());
};

const approve = async (page: Page) => {
  await page.getByRole("button", { name: "Approve", exact: true }).click(ready);
};

test(
  "a person approves their own agent once, and it reads only what they may read",
  { tag: CORE_WORKFLOW.agentApproval },
  async ({
    browser,
    browserErrors,
    colleague,
    ownOrganization,
    page,
    request,
  }) => {
    const matter = await createTestWorkspace(request, "agent-approval");
    // An agent holds no browser session.
    const agent = await playwrightRequest.newContext({
      storageState: { cookies: [], origins: [] },
    });
    const theirs = await openBrowserOf({
      api: colleague.api,
      browser,
      browserErrors,
    });
    try {
      const { claim, claim_token: claimToken } = await askForAccess(
        agent,
        ownOrganization.email,
      );
      const link = new URL(claim.verification_uri_complete);
      const address = `${link.pathname}${link.search}`;
      expect(await askForToken(agent, claimToken)).toEqual(
        expect.objectContaining({ error: "authorization_pending" }),
      );

      // The code belongs to one person: a colleague cannot answer for them.
      await theirs.page.goto(address, { waitUntil: "commit" });
      await approve(theirs.page);
      await expect(
        theirs.page.getByText(NOT_FOUND, { exact: true }),
        "a colleague's approval finds no request",
      ).toBeVisible(ready);

      await page.goto(address, { waitUntil: "commit" });
      const permissions = page.locator('[data-slot="permission-row"]').filter({
        has: page.getByText("Can read", { exact: true }),
      });
      await expect(
        permissions.getByText("Documents, matters and contacts and search", {
          exact: true,
        }),
      ).toBeVisible(ready);
      const code = page.getByRole("textbox", {
        name: "Enter the code shown in your AI app",
        exact: true,
      });
      await expect(code).toHaveValue(claim.user_code);
      await code.fill(`${claim.user_code.slice(0, -1)}-`);
      await approve(page);
      await expect(page.getByText(NOT_FOUND, { exact: true })).toBeVisible(
        ready,
      );

      // The approval is stored, but the page never hears of it.
      await code.fill(claim.user_code);
      await loseFirstReply(page, { method: "POST", path: CONFIRM });
      await approve(page);
      await expect(
        page.getByText("Something went wrong. Please try again."),
      ).toBeVisible(ready);
      await approve(page);
      const connected = page.getByRole("heading", {
        name: "Your AI app is connected",
        exact: true,
      });
      await expect(
        connected,
        "the second press finds the approved agent",
      ).toBeVisible(ready);

      const received: { accessToken: string; scope: string }[] = [];
      await expect
        .poll(
          async () => {
            const answer = await askForToken(agent, claimToken);
            if ("access_token" in answer) {
              received.push({
                accessToken: answer.access_token,
                scope: answer.scope,
              });
            }
            return received.length;
          },
          { ...ready, intervals: [(claim.interval + 1) * 1000] },
        )
        .toBe(1);
      const [granted] = received;
      if (granted === undefined) {
        panic("The approved agent must receive its access");
      }
      expect(
        granted.scope.split(" ").toSorted(),
        "the agent may only read and search",
      ).toEqual(["stella:read", "stella:search"]);

      const { accessToken } = granted;
      const matters = await readMcpTool(agent, {
        accessToken,
        name: "list_matters",
        args: {},
      });
      expect(matters.text, "the agent reads the person's matter").toContain(
        matter.id,
      );
      const refused = await refusedMcpTool(agent, {
        accessToken,
        name: "save_task",
        args: { matter_id: matter.id, name: randomUUID() },
      });
      expect(
        v.parse(refusalSchema, JSON.parse(refused.text)).error.code,
        "the agent may not write",
      ).toBe("missing_scope");
    } finally {
      await theirs.close();
      await agent.dispose();
    }
  },
);
