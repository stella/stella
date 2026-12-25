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
const OTHER_TOOL = /^JurisRank/u;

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
    await expect(
      page.getByRole("heading", { level: 1, name: "Tools", exact: true }),
    ).toBeVisible(ready);
    const tool = page.getByRole("button", { name: TOOL_HEADING, exact: true });
    const otherTool = page.getByRole("button", { name: OTHER_TOOL });
    await expect(tool).toBeVisible(ready);
    await expect(otherTool).toBeVisible(ready);

    // Search for a published tool and open it.
    const search = page.getByRole("searchbox", {
      name: "Search skills and tools",
    });
    await expect(search).toBeVisible(ready);
    await expect(async () => {
      await search.fill("");
      await search.fill(TOOL_HEADING);
      await expect(otherTool, "the search leaves other tools out").toBeHidden({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_1_SECOND_MS,
      });
    }).toPass({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS });

    await tool.click(ready);
    await expect(page).toHaveURL(
      new RegExp(`/knowledge/tools/${TOOL_SLUG}$`, "u"),
      ready,
    );
    await expect(
      page
        .getByRole("heading", { level: 2, name: TOOL_HEADING, exact: true })
        .first(),
    ).toBeVisible(ready);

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
    await expect(
      page
        .getByRole("heading", { level: 2, name: TOOL_HEADING, exact: true })
        .first(),
    ).toBeVisible(ready);
    await expect(downloadLink).toBeVisible(ready);

    // Independent readback of the public tool document without any session cookie.
    const bytes = await readDownload(
      async () =>
        await request.get(`${e2eEnv.webOrigin}/knowledge/tools/${TOOL_SLUG}`),
    );
    const html = bytes.toString("utf-8");
    const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
    // The name can stand in an element of its own inside the heading.
    expect(main, "the tool stands in the page's main part").toMatch(
      new RegExp(`<h2\\b[^>]*>(?:<[^>]+>)*${TOOL_HEADING}<`, "u"),
    );
  },
);
