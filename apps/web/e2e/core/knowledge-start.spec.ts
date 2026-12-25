import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { apiGet, apiWrite } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

type Clauses = ApiOk<"v1/clauses", "get">;
type Clause = ApiOk<"v1/clauses/:clauseId", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const COLLEAGUE_CLAUSE = "Governing law";
const COLLEAGUE_TEXT = "The law of the seller's seat applies.";
const CLAUSE = "Late payment";
const TEXT = "Interest runs from the day after the due date.";

/** Finds an item on the start page by a word of its title and opens it. */
const openFromStart = async (page: Page, title: string, others: string[]) => {
  await page.goto("/knowledge", { waitUntil: "commit" });
  const row = (name: string) =>
    page.getByRole("link").filter({ hasText: name });
  for (const name of [title, ...others]) {
    await expect(row(name), `the start page lists ${name}`).toHaveCount(
      1,
      ready,
    );
  }
  await page
    .getByRole("searchbox", { name: "Search the library", exact: true })
    .fill(title.toLowerCase(), ready);
  for (const name of others) {
    await expect(row(name)).toHaveCount(0, ready);
  }
  await row(title).click(ready);
};

test(
  "the knowledge start page leads to a new clause and back to everyone's own",
  { tag: CORE_WORKFLOW.knowledgeStart },
  async ({ browser, browserErrors, colleague, page, request }) => {
    await apiWrite(colleague.api, {
      method: "put",
      path: "v1/clauses",
      body: { title: COLLEAGUE_CLAUSE, body: [{ text: COLLEAGUE_TEXT }] },
    });
    const wordingOn = (tab: Page) =>
      tab.locator('[contenteditable="true"]').first();

    await test.step("a clause begins on the start page", async () => {
      await page.goto("/knowledge", { waitUntil: "commit" });
      await page
        .getByRole("button", { name: "New item", exact: true })
        .click(ready);
      await page
        .getByRole("menuitem", { name: "Clause", exact: true })
        .click(ready);
      const newClause = page.getByRole("dialog", { name: "New clause" });
      await newClause
        .getByRole("textbox", { name: "Title", exact: true })
        .fill(CLAUSE, ready);
      await newClause.locator('[contenteditable="true"]').click(ready);
      await page.keyboard.insertText(TEXT);
      await newClause
        .getByRole("button", { name: "Save", exact: true })
        .click(ready);
      await expect(newClause).toBeHidden(ready);
    });

    await test.step("the start page finds what a colleague keeps there", async () => {
      await openFromStart(page, COLLEAGUE_CLAUSE, [CLAUSE]);
      await expect(
        wordingOn(page),
        "the row opens the clause it names",
      ).toContainText(COLLEAGUE_TEXT, ready);
      await page.reload({ waitUntil: "commit" });
      await expect(wordingOn(page)).toContainText(COLLEAGUE_TEXT, ready);
    });

    await test.step("the colleague finds the new clause on theirs", async () => {
      const theirs = await openBrowserOf({
        api: colleague.api,
        browser,
        browserErrors,
      });
      const stopWatching = watchColleague(theirs.context);
      try {
        await openFromStart(theirs.page, CLAUSE, [COLLEAGUE_CLAUSE]);
        await expect(wordingOn(theirs.page)).toContainText(TEXT, ready);
      } finally {
        stopWatching();
        await theirs.close();
      }
    });

    const { items } = await apiGet<Clauses>(colleague.api, "/clauses");
    const { id } =
      items.find(({ title }) => title === CLAUSE) ??
      panic("The colleague cannot see the new clause");
    const stored = await apiGet<Clause>(request, `/clauses/${id}`);
    expect(stored.body.map(({ text }) => text)).toEqual([TEXT]);
  },
);
