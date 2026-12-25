import { E2E_API_ORIGIN } from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_1_SECOND_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
} from "../helpers/wait-budgets";
import { readDownload } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const TOOL_SLUG = "contract-review-anthropic";
const TOOL_HEADING = "Contract Review";
const OTHER_TOOL = "ARES";

test.use({ storageState: { cookies: [], origins: [] } });

test(
  "a signed-out visitor can search public tools, open a tool, and verify its download link",
  { tag: CORE_WORKFLOW.publicTools },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

    // Confirm the browser context is genuinely signed out.
    const session = await request.get(`${E2E_API_ORIGIN}/api/auth/get-session`);
    expect(session.ok()).toBe(true);
    expect(await session.json()).toBeNull();

    await page.goto("/knowledge/tools/catalogue", {
      waitUntil: "domcontentloaded",
    });

    // Search for a published tool and open it.
    const search = page.getByRole("searchbox", {
      name: "Search skills and tools",
      exact: true,
    });
    await expect(search).toBeVisible(ready);
    const tool = page.getByRole("group", { name: TOOL_HEADING, exact: true });
    await expect(async () => {
      await search.fill("");
      await search.fill(TOOL_HEADING);
      await expect(tool).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_1_SECOND_MS,
      });
      await expect(
        page.getByRole("group", { name: OTHER_TOOL, exact: true }),
      ).toHaveCount(0, { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_1_SECOND_MS });
    }).toPass({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS });

    await tool
      .getByRole("button", { name: TOOL_HEADING, exact: true })
      .click(ready);
    await expect(page).toHaveURL(
      new RegExp(`/knowledge/tools/${TOOL_SLUG}$`, "u"),
      ready,
    );
    const heading = page.getByRole("heading", {
      level: 2,
      name: TOOL_HEADING,
      exact: true,
    });
    await expect(heading).toBeVisible(ready);

    // Verify the download affordance is rendered with a real GitHub archive link.
    const downloadLink = page.getByRole("link", {
      name: "Download upstream archive",
      exact: true,
    });
    await expect(downloadLink).toBeVisible(ready);
    const href = await downloadLink.getAttribute("href");
    expect(href).toMatch(
      /^https:\/\/codeload\.github\.com\/[^/]+\/[^/]+\/zip\/[0-9a-f]{40}$/u,
    );

    // Reload the tool page directly and confirm it renders the same content signed out.
    await page.reload({ waitUntil: "commit" });
    await expect(heading).toBeVisible(ready);
    await expect(downloadLink).toBeVisible(ready);

    // Independent readback of the public tool document without any session cookie.
    const bytes = await readDownload(
      async () =>
        await request.get(`${e2eEnv.webOrigin}/knowledge/tools/${TOOL_SLUG}`),
    );
    const html = bytes.toString("utf-8");
    expect(html).toContain("<main");
    expect(html).toContain(TOOL_HEADING);
  },
);
