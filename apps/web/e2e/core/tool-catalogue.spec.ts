import * as v from "valibot";

import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import { enterMailedCode, requestCode } from "../helpers/auth-pages";
import { closeNotice } from "../helpers/notice";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_1_SECOND_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
} from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

type Connectors = ApiOk<"v1/mcp/connectors", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const TOOL = "ARES";
const TOOL_PAGE = "/knowledge/tools/ares";
const SKILL_NAME = "Lease Review Café";
const SKILL_SLUG = "lease-review-cafe";

const proposedManifest = v.object({
  slug: v.string(),
  displayName: v.string(),
  author: v.string(),
});

test(
  "a tool found in the public catalogue is added after signing in and serves the whole organization",
  { tag: CORE_WORKFLOW.toolCatalogue },
  async ({
    browser,
    browserErrors,
    colleague,
    ownOrganization: { email },
    page,
    request,
  }) => {
    const toolIsOn = async () => {
      const { nativeTools } = await apiGet<Connectors>(
        colleague.api,
        "/mcp/connectors",
      );
      return nativeTools.some(
        ({ displayName, enabled }) => displayName === TOOL && enabled,
      );
    };
    expect(await toolIsOn()).toBe(false);

    const signedOut = await openBrowserOf({
      api: null,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(signedOut.context);
    const visitor = signedOut.page;
    try {
      // Without an account, a visitor can propose a skill of their own.
      await visitor.goto("/knowledge/tools/catalogue", {
        waitUntil: "commit",
      });
      await visitor
        .getByRole("link", { name: "Add a skill", exact: true })
        .click(ready);
      await expect(
        visitor.getByRole("heading", {
          name: "Contribute a tool",
          exact: true,
        }),
      ).toBeVisible(ready);
      const field = (name: string) =>
        visitor.getByRole("textbox", { name, exact: true });
      await expect(async () => {
        await field("Skill name").fill("");
        await field("Skill name").fill(SKILL_NAME);
        await expect(field("Slug")).toHaveValue(SKILL_SLUG, {
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_1_SECOND_MS,
        });
      }).toPass({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS });
      await field("Description").fill("Reviews a commercial lease.");
      await field("Author name").fill("Irena Kalina");
      await visitor
        .getByRole("button", { name: "In this repository", exact: true })
        .click(ready);
      const proposal = visitor.getByRole("link", {
        name: "Open a GitHub pull request",
        exact: true,
      });
      await expect(proposal).toBeVisible(ready);
      const { searchParams } = new URL(
        (await proposal.getAttribute("href")) ?? "",
      );
      expect(
        v.parse(
          proposedManifest,
          JSON.parse(searchParams.get("value") ?? "null"),
        ),
        "the proposal carries what the person typed",
      ).toEqual({
        slug: SKILL_SLUG,
        displayName: SKILL_NAME,
        author: "Irena Kalina",
      });
      expect(searchParams.get("filename")).toContain(`/${SKILL_SLUG}/`);

      // Adding a published tool asks for an account, then goes on with it.
      await visitor.goBack({ waitUntil: "commit" });
      await visitor
        .getByRole("group", { name: TOOL, exact: true })
        .getByRole("button", { name: TOOL, exact: true })
        .click(ready);
      await expect(visitor).toHaveURL(
        ({ pathname }) => pathname === TOOL_PAGE,
        ready,
      );
      const add = visitor.getByRole("button", {
        name: "Add to stella",
        exact: true,
      });
      await add.click(ready);
      await expect(
        visitor.getByRole("dialog", { name: "Sign in", exact: true }),
      ).toBeVisible(ready);
      await requestCode(visitor, email);
      await enterMailedCode(visitor, email);
      const question = visitor.getByRole("alertdialog", {
        name: `Add ${TOOL} to your workspace?`,
        exact: true,
      });
      await expect(question, "signing in leads back to the tool").toBeVisible(
        ready,
      );

      // The link alone adds nothing, also when the page is opened again.
      await visitor.reload({ waitUntil: "commit" });
      await expect(question).toBeVisible(ready);
      expect(await toolIsOn(), "the tool waits for the answer").toBe(false);
      // The connection drops as the person agrees: nothing is added, they are
      // told so, and the page's own button adds the tool.
      let dropped = 0;
      await visitor.route(
        ({ pathname }) => pathname.startsWith("/v1/mcp/native-tools/"),
        async (route) => {
          if (route.request().method() !== "PATCH" || dropped > 0) {
            await route.fallback();
            return;
          }
          dropped += 1;
          await route.abort("connectionreset");
        },
      );
      await question
        .getByRole("button", { name: "Add to stella", exact: true })
        .click(ready);
      await closeNotice(
        visitor,
        visitor.getByRole("heading", { name: "Install failed", exact: true }),
        ready,
      );
      expect(dropped).toBe(1);
      expect(await toolIsOn(), "a failed try adds nothing").toBe(false);
      await add.click(ready);
      const installed = visitor.getByRole("button", {
        name: "Installed",
        exact: true,
      });
      await expect(installed, "the organization has the tool").toBeVisible(
        ready,
      );
      await visitor.reload({ waitUntil: "commit" });
      await expect(installed, "the tool is still added").toBeVisible(ready);
      await expect(question).toBeHidden();
    } finally {
      stopWatching();
      await signedOut.close();
    }

    // A colleague may use the tool, not decide about it.
    const theirs = await openBrowserOf({
      api: colleague.api,
      browser,
      browserErrors,
    });
    try {
      await theirs.page.goto("/knowledge/tools", { waitUntil: "commit" });
      await expect(
        theirs.page
          .getByRole("group", { name: TOOL, exact: true })
          .getByRole("button", { name: "Use in chat", exact: true }),
        "a colleague can use the added tool",
      ).toBeVisible(ready);
      await theirs.page.goto(TOOL_PAGE, { waitUntil: "commit" });
      await expect(
        theirs.page.getByRole("button", {
          name: "You do not have permission to do this.",
          exact: true,
        }),
        "a colleague cannot add tools for everybody",
      ).toBeVisible(ready);
    } finally {
      await theirs.close();
    }

    // An integration's sign-in that nobody here began connects nothing.
    await page.goto("/knowledge/tools", { waitUntil: "commit" });
    const listed = page
      .getByRole("group", { name: TOOL, exact: true })
      .getByRole("button", { name: "Use in chat", exact: true });
    await expect(listed).toBeVisible(ready);
    const answer = new URLSearchParams({
      code: "unasked",
      state: "a".repeat(43),
    });
    await page.goto(
      `${E2E_API_ORIGIN}/v1/mcp/oauth/callback?${answer.toString()}`,
      { waitUntil: "commit" },
    );
    await expect(
      page.getByRole("heading", {
        name: "Integration not connected",
        exact: true,
      }),
      "the person learns that nothing was connected",
    ).toBeVisible(ready);
    await page
      .getByRole("link", { name: "Try again", exact: true })
      .click(ready);
    await expect(listed).toBeVisible(ready);
    const connections = await apiGet<ApiOk<"v1/mcp/connections", "get">>(
      request,
      "/mcp/connections",
    );
    expect(connections.connections).toEqual([]);
    expect(await toolIsOn()).toBe(true);
  },
);
