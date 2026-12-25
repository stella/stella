import * as v from "valibot";

import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import { waitForHydratedPage } from "../helpers/decision-reader";
import { e2eEnv } from "../helpers/env";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_2_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
} from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

type StatuteBySlug = ApiOk<"v1/law/statutes/by-slug/:slug", "get">;

const ACT_SLUG = "998-2024-sb-synthetic-procedure-act";
const ACT_NUMBER = "998/2024";
const SEARCH_TERM = "syntetickém řízení";
const HISTORICAL_VERSION = "2021-01-01";
const SECTION_2_CURRENT =
  "Soud rozhodne o návrhu do šedesáti dnů od jeho doručení.";
const SECTION_2_HISTORICAL =
  "Soud rozhodne o návrhu do třiceti dnů od jeho doručení.";
const SECTION_3_TEXT = "Účastník může podat návrh elektronicky.";

const searchResultsSchema = v.object({
  items: v.array(v.object({ slug: v.nullable(v.string()) })),
});

test(
  "searching a statute, switching to a historical consolidation, and reading a missing section cleanly",
  { tag: CORE_WORKFLOW.statuteInTime },
  async ({ browser, browserErrors, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

    // Wait for the real search index to serve the seeded act before driving the UI.
    await expect
      .poll(async () => {
        const response = await request.post(
          `${E2E_API_ORIGIN}/v1/law/statutes/search`,
          {
            data: {
              country: "CZE",
              query: SEARCH_TERM,
            },
          },
        );
        if (!response.ok()) {
          return false;
        }
        const parsed = v.safeParse(searchResultsSchema, await response.json());
        return (
          parsed.success &&
          parsed.output.items.some(({ slug }) => slug === ACT_SLUG)
        );
      }, ready)
      .toBe(true);

    await page.goto("/law/cze/statutes", { waitUntil: "domcontentloaded" });
    await waitForHydratedPage(page);
    const searchBox = page.getByRole("searchbox", {
      name: "Search statutes",
      exact: true,
    });
    await expect(searchBox).toBeVisible(ready);
    const searchDone = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes("/v1/law/statutes/search") &&
        res.ok(),
      ready,
    );
    const hydrated = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_2_SECONDS_MS };
    await expect(async () => {
      await searchBox.fill("");
      await searchBox.fill(SEARCH_TERM);
      await expect(page).toHaveURL(/[?&]q=/u, hydrated);
    }).toPass(ready);
    await searchDone;

    const actLink = page.getByRole("link", {
      name: new RegExp(ACT_NUMBER.replace("/", "\\/"), "u"),
    });
    await expect(actLink.first()).toBeVisible(ready);
    await actLink.first().click(ready);

    // Desktop results open in the side inspector first; move to the main reader.
    const inspector = page.locator('[data-slot="inspector-dock-pane"]');
    const moveToMain = inspector.getByRole("link", {
      name: "Move to main view",
      exact: true,
    });
    await expect(moveToMain).toBeVisible(ready);
    await moveToMain.click(ready);

    await expect(page).toHaveURL(
      new RegExp(`/law/cze/statutes/${ACT_SLUG}(?:$|[?#])`, "u"),
      ready,
    );
    await expect(page.getByText(SECTION_2_CURRENT)).toBeVisible(ready);
    await expect(page.getByText(SECTION_3_TEXT)).toBeVisible(ready);

    // Open section 2 via the Contents outline.
    await page
      .getByRole("button", { name: /^Contents/u })
      .first()
      .click(ready);
    await page.locator('[data-contents-anchor="par_2"]').click(ready);
    await expect(page.locator('[data-anchor="par_2"]')).toBeInViewport(ready);

    // Switch to the 2021 consolidation through the version menu (not the date picker or Compare button).
    await page.getByRole("button", { name: /^Jan 1, 2026\s*–/u }).click(ready);
    await page.getByRole("button", { name: /^Jan 1, 2021\s*–/u }).click(ready);

    await expect(page, "the menu opens the chosen version").toHaveURL(
      new RegExp(`/law/cze/statutes/${ACT_SLUG}/v/${HISTORICAL_VERSION}`, "u"),
      ready,
    );
    await expect(page.getByText(SECTION_2_HISTORICAL)).toBeVisible(ready);
    await expect(page.getByText(SECTION_2_CURRENT)).toHaveCount(0);

    // Reload the dated link and verify the historical wording persists.
    const datedUrl = page.url();
    await page.reload({ waitUntil: "commit" });
    await expect(page.getByText(SECTION_2_HISTORICAL)).toBeVisible(ready);
    await expect(page.getByText(SECTION_2_CURRENT)).toHaveCount(0);

    // Interruption: open a section that was not in force in 2021 (#par_3) and a date before the act existed.
    const absentSection = new URL(datedUrl);
    absentSection.hash = "par_3";
    await page.goto(absentSection.href, {
      waitUntil: "commit",
    });
    await expect(page.getByText(SECTION_2_HISTORICAL)).toBeVisible(ready);
    await expect(page.getByText(SECTION_3_TEXT)).toHaveCount(0);

    await page.goto(`/law/cze/statutes/${ACT_SLUG}?asOf=2018-06-01`, {
      waitUntil: "commit",
    });
    await expect(
      page.getByText(
        "No version of this act was in force on the selected date.",
      ),
    ).toBeVisible(ready);

    // Verify the dated link signed out and independently through the public API.
    const signedOutContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: { cookies: [], origins: [] },
    });
    const signedOutPage = await signedOutContext.newPage();
    const detachErrors = browserErrors.trackPage(signedOutPage);
    try {
      await signedOutPage.goto(datedUrl, { waitUntil: "commit" });
      await expect(signedOutPage.getByText(SECTION_2_HISTORICAL)).toBeVisible(
        ready,
      );
      await expect(signedOutPage.getByText(SECTION_2_CURRENT)).toHaveCount(0);

      const stored = await apiGet<StatuteBySlug>(
        signedOutContext.request,
        `/law/statutes/by-slug/${ACT_SLUG}?country=CZE&asOf=2021-06-15`,
      );
      expect(stored.versionValidFrom).toBe(HISTORICAL_VERSION);
      const storedText = stored.fulltext ?? JSON.stringify(stored.documentAst);
      expect(storedText).toContain(SECTION_2_HISTORICAL);
      expect(storedText).not.toContain(SECTION_2_CURRENT);
    } finally {
      detachErrors();
      await signedOutContext.close();
    }
  },
);
