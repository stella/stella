import { panic } from "better-result";

import { apiGet, apiWrite } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

type Clauses = ApiOk<"v1/clauses", "get">;
type Clause = ApiOk<"v1/clauses/:clauseId", "get">;
type Categories = ApiOk<"v1/clause-categories", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const CATEGORY = "Closing provisions";
const CLAUSE = "Notice of termination";
const STANDARD = "Either party may end the agreement with one month's notice.";
const VARIANT_LABEL = "Long notice";
const VARIANT = "Either party may end the agreement with six months' notice.";

test(
  "a new clause takes its category and its variant's wording, and outlives the category",
  { tag: CORE_WORKFLOW.clauseLibrary },
  async ({ page, request }) => {
    // An empty library shows an invitation in place of the categories.
    await apiWrite(request, {
      method: "put",
      path: "v1/clauses",
      body: { title: "Governing law", body: [{ text: "Local law applies." }] },
    });
    const toast = (title: string) =>
      page.getByRole("heading", { name: title, exact: true });
    const filter = page
      .locator('[data-slot="clause-list-filter"]')
      .getByRole("button");
    const sidebar = page.locator('[data-slot="category-sidebar"]');
    const category = sidebar.getByRole("button", {
      name: CATEGORY,
      exact: true,
    });
    const row = page.getByRole("listitem").filter({ hasText: CLAUSE });
    const wording = page.locator('[contenteditable="true"]').first();

    await page.goto("/knowledge/clauses", { waitUntil: "commit" });
    await filter.click(ready);
    await sidebar
      .getByRole("button", { name: "New category", exact: true })
      .click(ready);
    const newCategory = page.getByRole("dialog", { name: "New category" });
    await newCategory
      .getByRole("textbox", { name: "Category name" })
      .fill(CATEGORY, ready);
    await newCategory
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(newCategory).toBeHidden(ready);
    await expect(category).toBeVisible(ready);
    await page.keyboard.press("Escape");
    await expect(sidebar).toBeHidden(ready);

    await page
      .getByRole("button", { name: "New clause", exact: true })
      .click(ready);
    const newClause = page.getByRole("dialog", { name: "New clause" });
    await newClause
      .getByRole("textbox", { name: "Title", exact: true })
      .fill(CLAUSE, ready);
    await newClause.getByRole("combobox", { name: "Category" }).click(ready);
    await page
      .getByRole("option", { name: CATEGORY, exact: true })
      .click(ready);
    await newClause.locator('[contenteditable="true"]').click(ready);
    await page.keyboard.insertText(STANDARD);
    await newClause
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(toast("Clause created")).toBeVisible(ready);
    await expect(newClause).toBeHidden(ready);
    await expect(row, "the clause is filed in its category").toContainText(
      CATEGORY,
      ready,
    );
    const { items } = await apiGet<Clauses>(request, "/clauses");
    const { id } =
      items.find(({ title }) => title === CLAUSE) ??
      panic("The new clause is not in the library");
    const readClause = async () =>
      await apiGet<Clause>(request, `/clauses/${id}`);
    expect((await readClause()).body.map(({ text }) => text)).toEqual([
      STANDARD,
    ]);

    await row.getByRole("button").click(ready);
    await expect(wording).toContainText(STANDARD, ready);
    await page.getByRole("tab", { name: "Variants", exact: true }).click(ready);
    await page
      .getByRole("button", { name: "Add variant", exact: true })
      .click(ready);
    const newVariant = page.getByRole("dialog", { name: "Add variant" });
    await newVariant
      .getByRole("textbox", { name: "Variant label" })
      .fill(VARIANT_LABEL, ready);
    const variantText = newVariant.getByRole("textbox", {
      name: "Body",
      exact: true,
    });
    await variantText.fill(VARIANT, ready);
    const saveVariant = newVariant.getByRole("button", {
      name: "Save",
      exact: true,
    });

    // The connection drops before the request reaches the API.
    let dropped = 0;
    await page.route(
      ({ pathname }) =>
        pathname.replace(/\/$/u, "") === `/v1/clauses/${id}/variants`,
      async (route) => {
        if (route.request().method() !== "PUT" || dropped > 0) {
          await route.fallback();
          return;
        }
        dropped += 1;
        await route.abort("connectionreset");
      },
    );
    await saveVariant.click(ready);
    await expect(toast("Failed to save")).toBeVisible(ready);
    expect(dropped).toBe(1);
    await expect(variantText, "a failed save keeps the text").toHaveValue(
      VARIANT,
    );
    await saveVariant.click(ready);
    await expect(toast("Variant created")).toBeVisible(ready);
    await expect(newVariant).toBeHidden(ready);
    expect(
      (await readClause()).variants.map(({ label }) => label),
      "the repeated variant is stored once",
    ).toEqual([VARIANT_LABEL]);

    await page
      .getByRole("listitem")
      .filter({ hasText: VARIANT_LABEL })
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Use as main body", exact: true })
      .click(ready);
    await page
      .getByRole("alertdialog", { name: "Use as main body" })
      .getByRole("button", { name: "Use as main body", exact: true })
      .click(ready);
    await expect(toast("Variant set as main body")).toBeVisible(ready);

    await page.goto("/knowledge/clauses", { waitUntil: "commit" });
    await expect(row).toContainText(CATEGORY, ready);
    await expect(row).toContainText(VARIANT, ready);
    await filter.click(ready);
    await category.hover(ready);
    await category
      .locator("..")
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Delete category", exact: true })
      .click(ready);
    await page
      .getByRole("alertdialog", { name: "Delete category" })
      .getByRole("button", { name: "Delete", exact: true })
      .click(ready);
    await expect(category).toHaveCount(0, ready);
    await expect(row).toContainText("Uncategorized", ready);

    await page.reload({ waitUntil: "commit" });
    await expect(row).toContainText("Uncategorized", ready);
    await filter.click(ready);
    await expect(sidebar).toBeVisible(ready);
    await expect(category).toHaveCount(0);
    await page.keyboard.press("Escape");
    await row.getByRole("button").click(ready);
    await expect(wording).toContainText(VARIANT, ready);
    expect(
      (await apiGet<Categories>(request, "/clause-categories")).categories,
    ).toEqual([]);
    const stored = await readClause();
    expect(stored).toMatchObject({ categoryId: null, currentVersion: 2 });
    expect(stored.body.map(({ text }) => text)).toEqual([VARIANT]);
    expect(stored.variants.map(({ label }) => label)).toEqual([VARIANT_LABEL]);
  },
);
