import { panic } from "better-result";

import { apiDownloadFileField, apiGet, apiWrite } from "../helpers/api";
import {
  plainDocumentText,
  readDocumentXml,
  readSavedTemplate,
} from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSubmenu } from "../helpers/submenu";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type Categories = ApiOk<"v1/template-categories", "get">;
type Templates = ApiOk<"v1/templates", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const TEMPLATE = "Letter of authority";
const CATEGORY = "Court letters";
const SENTENCE = "Authority is given by";
const CLIENT = "Birchwood Joinery Ltd";

test(
  "a template written from nothing through a failed create is filed and fills a document",
  { tag: CORE_WORKFLOW.templateNew },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "template-new");
    const createPath = "/v1/templates/blank";

    await page.goto("/knowledge/templates", { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "New template", exact: true })
      .first()
      .click(ready);
    const dialog = page.getByRole("dialog", { name: "New template" });
    const name = dialog.getByRole("textbox", { name: "Name", exact: true });
    await name.fill(TEMPLATE, ready);
    const create = dialog.getByRole("button", { name: "Create", exact: true });

    // The connection drops before the request reaches the API.
    let dropped = 0;
    await page.route(
      ({ pathname }) => pathname.replace(/\/$/u, "") === createPath,
      async (route) => {
        if (dropped > 0) {
          await route.fallback();
          return;
        }
        dropped += 1;
        await route.abort("connectionreset");
      },
    );
    await create.click(ready);
    await expect.poll(() => dropped, ready).toBe(1);
    await expect(create).toBeEnabled(ready);
    await expect(name, "a failed create keeps the name").toHaveValue(TEMPLATE);
    await create.click(ready);
    await page.waitForURL(/\/knowledge\/templates\?template=/u, ready);
    const templateId =
      new URL(page.url()).searchParams.get("template") ??
      panic("The template has no address");

    const editor = page.getByRole("textbox", { name: "Document content" });
    await page
      .getByTestId("folio-editor")
      .locator("[data-page-number]")
      .first()
      .click(ready);
    await expect(editor).toBeFocused(ready);
    await page.keyboard.type(`${SENTENCE} /client`);
    const slashMenu = page
      .getByRole("listbox")
      .filter({ hasText: "Esc to close" });
    await expect(
      slashMenu.getByRole("option", { name: "Make field", selected: true }),
    ).toBeVisible(ready);
    await page.keyboard.press("Enter");
    await expect(editor).toContainText(`${SENTENCE} {{ client }}`, ready);
    await page.getByRole("button", { name: "Save", exact: true }).click(ready);
    await expect(
      page.getByRole("heading", { name: "Template saved", exact: true }),
    ).toBeVisible(ready);
    const saved = await readSavedTemplate(request, templateId);
    expect(saved.fieldCount).toBe(1);
    expect(saved.text).toContain(SENTENCE);

    await page
      .getByRole("button", { name: "Templates", exact: true })
      .click(ready);
    const row = page.getByRole("listitem").filter({ hasText: TEMPLATE });
    await row
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    const newCategory = page.getByRole("menuitem", {
      name: "New category",
      exact: true,
    });
    await openSubmenu({
      trigger: page.getByRole("menuitem", {
        name: "Move to category",
        exact: true,
      }),
      item: newCategory,
    });
    await newCategory.click(ready);
    const categoryDialog = page.getByRole("dialog", { name: "New category" });
    await categoryDialog
      .getByRole("textbox", { name: "Category name" })
      .fill(CATEGORY, ready);
    await categoryDialog
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(categoryDialog).toBeHidden(ready);
    await expect(row, "the template is filed in its category").toContainText(
      CATEGORY,
      ready,
    );

    await page.reload({ waitUntil: "commit" });
    await expect(row).toContainText(CATEGORY, ready);
    const { categories } = await apiGet<Categories>(
      request,
      "/template-categories",
    );
    const { items: templates } = await apiGet<Templates>(request, "/templates");
    expect(categories.map((category) => category.name)).toEqual([CATEGORY]);
    expect(templates.map(({ id, categoryId }) => ({ id, categoryId }))).toEqual(
      [{ id: templateId, categoryId: categories.at(0)?.id }],
    );
    await page
      .getByRole("button", { name: TEMPLATE, exact: true })
      .click(ready);
    await expect(editor).toContainText(SENTENCE, ready);

    const filled = await apiWrite(request, {
      method: "post",
      path: "v1/templates/:templateId/fill-to/:workspaceId",
      params: { templateId, workspaceId: matter.id },
      body: { values: { client: CLIENT }, name: "Authority.docx" },
    });
    expect(
      plainDocumentText(
        await readDocumentXml(
          await apiDownloadFileField(request, matter.id, filled.fieldId),
        ),
      ),
    ).toContain(`${SENTENCE} ${CLIENT}`);
  },
);
