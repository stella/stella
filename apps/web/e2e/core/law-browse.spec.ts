import { apiGet } from "../helpers/api";
import { waitForHydratedPage } from "../helpers/decision-reader";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const HOME = "/law?country=eu";
const COURT = "Court of Justice";
const CASE_NUMBER = "C-786/23";
/** How the decision opens in each language the seed holds it in. */
const OPENING = {
  en: "ORDER OF THE COURT (Sixth Chamber)",
  fr: "ORDONNANCE DE LA COUR (sixième chambre)",
};
const QUERY = "failure to act";

test(
  "a decision found court by court opens in both languages, and the reader clears what they searched and opened",
  { tag: CORE_WORKFLOW.lawBrowse },
  async ({ page, request }) => {
    const readHistory = async () =>
      (
        await apiGet<ApiOk<"v1/search-history", "get">>(
          request,
          "/search-history",
        )
      ).items;
    const kindsRead = async () =>
      (await readHistory()).map(({ kind }) => kind).toSorted();
    // Scheduled work counts the seeded courts after the stack starts.
    await expect
      .poll(
        async () =>
          (
            await apiGet<ApiOk<"v1/case/browse/courts", "get">>(
              request,
              "/case/browse/courts?country=EU",
            )
          ).courts,
        ready,
      )
      .toContain(COURT);
    expect(await readHistory()).toEqual([]);

    // Search from the home page of the law.
    await page.goto(HOME, { waitUntil: "commit" });
    await waitForHydratedPage(page);
    const box = page.getByRole("textbox", {
      name: "Search the legal database",
      exact: true,
    });
    await box.fill(QUERY, ready);
    await box.press("Enter");
    await page.waitForURL("**/law/cases?**", ready);
    await expect.poll(kindsRead, ready).toEqual(["search"]);

    // Then the way a reader without a search term goes: court, year, month.
    await page.goto("/law/eu", { waitUntil: "commit" });
    for (const step of [COURT, "2024", "July 2024", CASE_NUMBER]) {
      await page.getByRole("link", { name: step, exact: true }).click(ready);
    }
    await page.waitForURL("**/law/eu/cases/*/en/*", ready);
    const opening = (language: keyof typeof OPENING) =>
      page.getByRole("heading", { name: OPENING[language] });
    await expect(opening("en")).toBeVisible(ready);
    await expect
      .poll(kindsRead, {
        ...ready,
        message: "opening the decision is remembered",
      })
      .toEqual(["decision", "search"]);
    // Each language version has an address of its own; the reader picks one.
    await page
      .getByRole("combobox", { name: "Language", exact: true })
      .click(ready);
    await page
      .getByRole("option", { name: "French", exact: true })
      .click(ready);
    await page.waitForURL("**/law/eu/cases/*/fr/*", ready);
    await expect(opening("fr")).toBeVisible(ready);
    await expect(opening("en")).toBeHidden();

    // The home page brings the reader back to both.
    await page.goto(HOME, { waitUntil: "commit" });
    const remove = page.getByRole("button", { name: "Remove", exact: true });
    const recent = (text: string) =>
      page
        .locator("div")
        .filter({ has: remove })
        .filter({ hasText: text })
        .last();
    await expect(recent(QUERY)).toBeVisible(ready);
    await expect(recent(CASE_NUMBER).getByRole("link").first()).toHaveAttribute(
      "href",
      /^\/law\/eu\/cases\//u,
      ready,
    );
    await recent(QUERY)
      .getByRole("button", { name: "Remove", exact: true })
      .click(ready);
    await expect(page.getByRole("button", { name: QUERY })).toBeHidden(ready);
    await expect.poll(kindsRead, ready).not.toContain("search");

    // The API clears the list, and its reply gets lost.
    let replyLost = false;
    await page.route(
      ({ pathname }) => pathname.replace(/\/$/u, "") === "/v1/search-history",
      async (route) => {
        if (replyLost || route.request().method() !== "DELETE") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const reply = await route.fetch(ready);
        expect(reply.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await page
      .getByRole("button", { name: "Clear recent", exact: true })
      .click(ready);
    const question = page.getByRole("alertdialog", { name: "Clear recent" });
    const confirm = question.getByRole("button", {
      name: "Delete",
      exact: true,
    });
    await confirm.click(ready);
    await expect.poll(() => replyLost, ready).toBe(true);
    await expect(confirm).toBeEnabled(ready);
    await confirm.click(ready);
    await expect(question).toBeHidden(ready);
    await expect(page.getByText("No recent activity")).toBeVisible(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(box).toBeVisible(ready);
    await expect(remove).toBeHidden();
    expect(await readHistory()).toEqual([]);

    // The coverage page says what the database holds.
    await page.goto("/law/coverage", { waitUntil: "commit" });
    await expect(
      page.getByRole("heading", { name: "Case-law coverage", exact: true }),
    ).toBeVisible(ready);
    const coverage = await apiGet<ApiOk<"v1/case/coverage", "get">>(
      request,
      "/case/coverage",
    );
    expect(coverage, "the figures are counted").toHaveProperty("countries");
    await expect(
      page.getByRole("link", { name: "European Union", exact: true }).first(),
    ).toBeVisible(ready);
  },
);
