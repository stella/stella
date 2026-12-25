import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  apiDownloadFileField,
  apiGet,
  apiUploadTemplate,
  apiWrite,
} from "../helpers/api";
import {
  plainDocumentText,
  readDocumentXml,
  readSavedTemplate,
} from "../helpers/docx";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSubmenu } from "../helpers/submenu";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type TemplateClauses = ApiOk<"v1/templates/:templateId/clauses", "get">;
type Recipes = ApiOk<"v1/template-recipes", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const LEASE = "Workshop lease";
const STORAGE = "Storage agreement";
const DAY = "Monday";
// The scripted model names the field after the words it was asked about.
const DAY_LABEL = `Instead of ${DAY}`;
const RECIPE = "Payment day";
const CLAUSE = {
  title: "Late payment",
  wording: "Interest runs from the day after the payment day.",
};
const SLOT = "Late payment";
const RENAMED_SLOT = "Interest";
const FILLED_DAY = "Friday";
const STORAGE_LINE = "Storage is paid every";

test(
  "a suggested field, a renamed clause slot and a saved recipe hold in the templates that use them",
  { tag: CORE_WORKFLOW.templateParts },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "template-parts");
    const upload = async (name: string, paragraphs: readonly string[]) =>
      await apiUploadTemplate(request, {
        name,
        file: {
          name: `${name}.docx`,
          mimeType: DOCX_MIME_TYPE,
          buffer: await docxWithParagraphs(paragraphs),
        },
      });
    const lease = await upload(LEASE, [
      "The rent is paid every",
      DAY,
      `{{ clause("${SLOT}") }}`,
    ]);
    const storage = await upload(STORAGE, [STORAGE_LINE]);
    const clause = await apiWrite(request, {
      method: "put",
      path: "v1/clauses",
      body: { title: CLAUSE.title, body: [{ text: CLAUSE.wording }] },
    });
    await apiWrite(request, {
      method: "put",
      path: "v1/templates/:templateId/clauses",
      params: { templateId: lease.id },
      body: { clauseId: clause.id, slotName: SLOT },
    });

    const editor = page.getByRole("textbox", { name: "Document content" });
    const line = (text: string) =>
      page.locator(".layout-run-text", { hasText: text }).first();
    const save = page.getByRole("button", { name: "Save", exact: true });
    const savedNotice = page.getByRole("heading", {
      name: "Template saved",
      exact: true,
    });

    await page.goto(`/knowledge/templates?template=${lease.id}`, {
      waitUntil: "commit",
    });
    await line(DAY).click(ready);
    await expect(editor).toBeFocused(ready);
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    await page
      .getByRole("button", { name: DAY_LABEL, exact: true })
      .click(ready);
    await expect(editor).toContainText("{{ monday", ready);

    // The new field stays open, and its settings become a recipe.
    await page
      .getByRole("button", { name: "Save as recipe", exact: true })
      .click(ready);
    const recipeDialog = page.getByRole("dialog", { name: "Save as recipe" });
    await recipeDialog
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(RECIPE, ready);
    await recipeDialog
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(
      page.getByRole("heading", { name: "Recipe saved", exact: true }),
    ).toBeVisible(ready);
    await expect(recipeDialog).toBeHidden(ready);

    await page
      .getByRole("button", { name: "Go back", exact: true })
      .click(ready);
    await page.getByRole("button", { name: SLOT, exact: true }).click(ready);
    await expect(
      page.getByRole("button", { name: "Unlink", exact: true }),
      "the slot shows the clause that fills it",
    ).toBeVisible(ready);
    await page.getByRole("button", { name: SLOT, exact: true }).click(ready);
    const slotName = page.getByRole("textbox", {
      name: "Slot name",
      exact: true,
    });
    await slotName.fill(RENAMED_SLOT, ready);
    await slotName.press("Enter");
    await expect(editor).toContainText(
      `{{ clause("${RENAMED_SLOT}") }}`,
      ready,
    );

    // The API moves the link to the new slot, and its reply gets lost.
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        pathname.startsWith(`/v1/templates/${lease.id}/clauses/`),
      async (route) => {
        if (replyLost || route.request().method() !== "PATCH") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const reply = await route.fetch(ready);
        expect(reply.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await save.click(ready);
    await expect(
      page.getByRole("heading", { name: /^Network error\./u }),
    ).toBeVisible(ready);
    await expect(save, "the template still waits to be saved").toBeEnabled(
      ready,
    );
    await save.click(ready);
    await expect(savedNotice).toBeVisible(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(editor).toContainText(
      `{{ clause("${RENAMED_SLOT}") }}`,
      ready,
    );
    const savedLease = await readSavedTemplate(request, lease.id);
    expect(savedLease.fieldCount).toBe(1);
    expect(savedLease.text).toContain(DAY_LABEL);
    const { links } = await apiGet<TemplateClauses>(
      request,
      `/templates/${lease.id}/clauses`,
    );
    expect(
      links.map((link) => link.slotName),
      "the clause follows its slot to the new name",
    ).toEqual([RENAMED_SLOT]);

    // The second version is the first one the person saved.
    await page.getByRole("tab", { name: "History", exact: true }).click(ready);
    await page
      .locator("div")
      .filter({ has: page.getByText("Version 2", { exact: true }) })
      .filter({ has: page.getByRole("button", { name: "Summarize changes" }) })
      .last()
      .getByRole("button", { name: "Summarize changes", exact: true })
      .click(ready);
    await expect(
      page.getByText(new RegExp(`^No longer there: ${DAY}`, "u")),
      "the summary names what the version replaced",
    ).toBeVisible(ready);

    const filled = await apiWrite(request, {
      method: "post",
      path: "v1/templates/:templateId/fill-to/:workspaceId",
      params: { templateId: lease.id, workspaceId: matter.id },
      body: { values: { monday: FILLED_DAY }, name: "Lease.docx" },
    });
    const document = plainDocumentText(
      await readDocumentXml(
        await apiDownloadFileField(request, matter.id, filled.fieldId),
      ),
    );
    expect(document).toContain(FILLED_DAY);
    expect(document, "the clause fills the renamed slot").toContain(
      CLAUSE.wording,
    );

    await page.goto(`/knowledge/templates?template=${storage.id}`, {
      waitUntil: "commit",
    });
    await line(STORAGE_LINE).click(ready);
    await expect(editor).toBeFocused(ready);
    await page.keyboard.press("End");
    await page
      .locator('[data-slot="split-button"]')
      .getByRole("button", { name: "Insert", exact: true })
      .click(ready);
    const recipe = page.getByRole("menuitem", { name: RECIPE, exact: true });
    await openSubmenu({
      trigger: page.getByRole("menuitem", { name: "Recipes", exact: true }),
      item: recipe,
    });
    await recipe.click(ready);
    await expect(editor).toContainText(`${STORAGE_LINE}{{ monday`, ready);
    await save.click(ready);
    await expect(savedNotice).toBeVisible(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByRole("button", { name: DAY_LABEL }),
      "the inserted field keeps its name",
    ).toBeVisible(ready);
    const savedStorage = await readSavedTemplate(request, storage.id);
    expect(savedStorage.fieldCount).toBe(1);
    expect(savedStorage.text).toContain(DAY_LABEL);
    const { recipes } = await apiGet<Recipes>(request, "/template-recipes");
    expect(recipes.map(({ name }) => name)).toEqual([RECIPE]);
  },
);
