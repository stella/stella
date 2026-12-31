import { panic } from "better-result";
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

type DecisionBySlug = ApiOk<"v1/case/decisions/by-slug/:slug", "get">;

const TARGET_CASE_NUMBER = "DEMO 21 Cdo 901/2025";
const OTHER_COURT_CASE_NUMBER = "DEMO 31 ÚS 903/2026";
const TARGET_COURT = "Nejvyšší soud";
const SEARCH_TERM = "výpovědní doba";
const REASONING_SNIPPET =
  "výpovědní doby, která začíná dnem doručení výpovědi druhé smluvní straně";

const searchResultsSchema = v.object({
  hits: v.array(v.object({ caseNumber: v.string() })),
});

test(
  "searching case law, filtering by court, following a citation, and opening the link signed out",
  { tag: CORE_WORKFLOW.caseLawSearch },
  async ({ browser, browserErrors, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

    // Wait for the real search index to serve the seeded decisions before driving the UI.
    await expect
      .poll(async () => {
        const response = await request.post(
          `${E2E_API_ORIGIN}/v1/case/decisions/search`,
          {
            data: {
              country: "CZE",
              query: SEARCH_TERM,
            },
          },
        );
        const raw = await response.text();
        if (!response.ok()) {
          return `${String(response.status())}: ${raw.slice(0, 400)}`;
        }
        const parsed = v.safeParse(searchResultsSchema, JSON.parse(raw));
        if (!parsed.success) {
          return `unparsed: ${raw.slice(0, 400)}`;
        }
        return parsed.output.hits.map(({ caseNumber }) => caseNumber);
      }, ready)
      .toEqual(
        expect.arrayContaining([TARGET_CASE_NUMBER, OTHER_COURT_CASE_NUMBER]),
      );

    await page.goto("/law/cases?country=cze", {
      waitUntil: "domcontentloaded",
    });
    await waitForHydratedPage(page);
    const searchBox = page.getByRole("searchbox", {
      name: "Search case law",
      exact: true,
    });
    await expect(searchBox).toBeVisible(ready);
    const searchDone = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes("/v1/case/decisions/search") &&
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

    const main = page.getByRole("main");
    const targetRow = main.getByText(TARGET_CASE_NUMBER, { exact: true });
    const otherCourtRow = main.getByText(OTHER_COURT_CASE_NUMBER, {
      exact: true,
    });
    await expect(targetRow).toBeVisible(ready);
    await expect(otherCourtRow).toBeVisible(ready);

    // Narrow to the Supreme Court and verify the other court's decision drops out.
    await page.getByRole("button", { name: /^Filters/u }).click(ready);
    await page
      .getByRole("radio", { name: new RegExp(`^${TARGET_COURT}\\b`, "u") })
      .click(ready);
    await page.keyboard.press("Escape");

    await expect(targetRow).toBeVisible(ready);
    await expect(
      otherCourtRow,
      "the other court's decision leaves the list",
    ).toBeHidden(ready);

    // Open the decision from the filtered results and move it to the main reader.
    await targetRow.click(ready);
    const inspector = page.locator('[data-slot="inspector-dock-pane"]');
    await expect(inspector.getByText(REASONING_SNIPPET)).toBeVisible(ready);
    await inspector
      .getByRole("link", { name: "Move to main view", exact: true })
      .click(ready);
    await expect(page).toHaveURL(/\/law\/cze\/cases\//u, ready);
    const decisionUrl = page.url();
    const decisionPath = new URL(decisionUrl).pathname;
    const decisionSlug =
      decisionPath.split("/").findLast(Boolean) ??
      panic("Decision URL has no slug segment");
    await expect(page.getByText(REASONING_SNIPPET)).toBeVisible(ready);

    // Follow a cited provision link from the decision to the Labour Code.
    const provisionsButton = page.getByRole("button", {
      name: /Provisions cited/u,
    });
    await expect(provisionsButton).toBeVisible(ready);
    await provisionsButton.click(ready);
    await expect(
      page.getByRole("button", { name: "§ 51 para. 1", exact: true }),
    ).toBeVisible(ready);
    await page
      .getByRole("link", { name: "Open in stella", exact: true })
      .first()
      .click(ready);
    await expect(page).toHaveURL(
      /\/law\/cze\/statutes\/262-2006-sb-zakonik-prace/u,
      ready,
    );
    await expect(page.getByText("§ 51").first()).toBeVisible(ready);

    // Back and forward across statute -> decision -> filtered search results.
    await page.goBack({ waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(
      new RegExp(decisionPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
      ready,
    );
    await expect(page.getByText(REASONING_SNIPPET)).toBeVisible(ready);

    await page.goBack({ waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/law\/cases/u, ready);
    // Wait for the grid and one case link before checking all of main.
    const grid = main.getByRole("grid");
    await expect(grid).toBeVisible(ready);
    await expect(
      grid.getByRole("link", { name: TARGET_CASE_NUMBER, exact: true }),
    ).toHaveCount(1, ready);
    await expect(targetRow).toBeVisible(ready);
    await expect(otherCourtRow).toBeHidden(ready);

    await page.goForward({ waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(
      new RegExp(decisionPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
      ready,
    );

    await page.goForward({ waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(
      /\/law\/cze\/statutes\/262-2006-sb-zakonik-prace/u,
      ready,
    );

    // Reload the decision directly on its canonical URL.
    await page.goto(decisionUrl, { waitUntil: "commit" });
    await expect(page.getByText(TARGET_CASE_NUMBER).first()).toBeVisible(ready);
    await expect(page.getByText(REASONING_SNIPPET)).toBeVisible(ready);

    // Open the exact same decision link signed out and verify via the public API.
    const signedOutContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: { cookies: [], origins: [] },
    });
    const signedOutPage = await signedOutContext.newPage();
    const detachErrors = browserErrors.trackPage(signedOutPage);
    try {
      await signedOutPage.goto(decisionUrl, { waitUntil: "commit" });
      await expect(
        signedOutPage.getByText(TARGET_CASE_NUMBER).first(),
      ).toBeVisible(ready);
      await expect(signedOutPage.getByText(TARGET_COURT).first()).toBeVisible(
        ready,
      );
      await expect(signedOutPage.getByText(REASONING_SNIPPET)).toBeVisible(
        ready,
      );

      const stored = await apiGet<DecisionBySlug>(
        signedOutContext.request,
        `/case/decisions/by-slug/${encodeURIComponent(decisionSlug)}?country=CZE`,
      );
      expect(stored).toMatchObject({
        caseNumber: TARGET_CASE_NUMBER,
        court: TARGET_COURT,
        country: "CZE",
      });
      const storedText = stored.fulltext ?? JSON.stringify(stored.documentAst);
      expect(storedText).toContain(REASONING_SNIPPET);
    } finally {
      detachErrors();
      await signedOutContext.close();
    }
  },
);
