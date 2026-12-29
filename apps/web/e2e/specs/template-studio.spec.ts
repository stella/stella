import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiDelete, apiUploadTemplate } from "../helpers/api";
import { readSavedTemplate } from "../helpers/docx";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_20_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";

const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");
const FIT_DOCX_PATH = path.resolve(
  import.meta.dirname,
  "../fixtures/template-fit.docx",
);
const TEMPLATE_STUDIO_TEST_TIMEOUT_MS = 120_000;

test.describe("Template Studio", () => {
  test("fits the page to the viewport when the outline opens and the window narrows", async ({
    page,
    request,
  }) => {
    test.setTimeout(TEMPLATE_STUDIO_TEST_TIMEOUT_MS);
    let templateId: string | null = null;
    try {
      const templateName = `Template Studio Fit E2E ${randomUUID()}`;
      const uploadedTemplate = await apiUploadTemplate(request, {
        file: {
          name: "template-studio-fit-e2e.docx",
          mimeType: DOCX_MIME_TYPE,
          buffer: await readFile(FIT_DOCX_PATH),
        },
        name: templateName,
      });
      templateId = uploadedTemplate.id;

      await page.setViewportSize({ width: 1280, height: 1000 });
      await page.goto("/knowledge/templates", {
        waitUntil: "domcontentloaded",
      });
      const template = page.getByRole("button", {
        name: templateName,
        exact: true,
      });
      await expect(template).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
      });
      await template.click();
      const editor = page.getByTestId("folio-editor");
      await expect(editor.locator("[data-page-number]").first()).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
      });
      await expect(
        page
          .locator('[data-slot="inspector"]')
          .getByRole("button", { name: "Close", exact: true }),
      ).toBeVisible();

      const viewport = editor.locator("[data-folio-scroll]");
      const expectPageFits = async () => {
        await expect
          .poll(async () => {
            const viewportBox = await viewport.boundingBox();
            const documentPage = await editor
              .locator("[data-page-number]")
              .first()
              .boundingBox();
            return viewportBox && documentPage
              ? documentPage.width <= viewportBox.width
              : false;
          })
          .toBe(true);
      };
      await expectPageFits();
      const closedViewport = await viewport.boundingBox();
      if (!closedViewport) {
        throw new Error("Template viewport did not mount");
      }
      await page.getByRole("button", { name: "More formatting" }).click();
      await page.getByRole("button", { name: "Contents", exact: true }).click();
      await expect(
        page.getByTestId("folio-outline").getByRole("combobox"),
      ).toBeVisible();
      await expect
        .poll(async () => (await viewport.boundingBox())?.width)
        .toBeLessThan(closedViewport.width);
      await expectPageFits();

      await page.mouse.move(0, 0);
      await page.setViewportSize({ width: 600, height: 1000 });
      const inspectorBack = page.getByRole("button", {
        name: "Back",
        exact: true,
      });
      await expect(inspectorBack).toBeVisible();
      await inspectorBack.click();
      await expect(inspectorBack).toBeHidden();
      await expectPageFits();
    } finally {
      if (templateId !== null) {
        await apiDelete(request, `/templates/${templateId}`);
      }
    }
  });

  test(
    "persists authored fields and conditions across reload",
    { tag: CORE_WORKFLOW.template },
    async ({ page, request }) => {
      test.setTimeout(TEMPLATE_STUDIO_TEST_TIMEOUT_MS);

      let templateId: string | null = null;
      try {
        const testToken = randomUUID().replaceAll("-", "");
        const templateName = `Template Studio E2E ${testToken}`;
        const editToken = ` E2EEDIT${testToken}`;
        const conditionName = `e2e_condition_${testToken}`;
        const docxBuffer = await readFile(DOCX_PATH);
        const template = await apiUploadTemplate(request, {
          file: {
            name: "template-studio-e2e.docx",
            mimeType: DOCX_MIME_TYPE,
            buffer: docxBuffer,
          },
          name: templateName,
        });
        templateId = template.id;

        await page.goto("/knowledge/templates", {
          waitUntil: "domcontentloaded",
        });

        const templateButton = page.getByRole("button", {
          exact: true,
          name: templateName,
        });
        await expect(templateButton).toBeVisible({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        const historyLengthBeforeOpen = await page.evaluate(
          () => window.history.length,
        );
        await templateButton.click();
        await expect(page).toHaveURL(
          `/knowledge/templates?template=${template.id}`,
        );
        expect(await page.evaluate(() => window.history.length)).toBe(
          historyLengthBeforeOpen,
        );

        const sentence = "Stella E2E test document.";
        const fixtureText = page.locator(".layout-run-text", {
          hasText: sentence,
        });
        await expect(fixtureText).toBeVisible({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
        });
        await fixtureText.click();
        const documentEditor = page.getByRole("textbox", {
          name: "Document content",
        });
        // The layout run receives the click in the middle of the sentence.
        await expect(documentEditor).toBeFocused();
        await page.keyboard.press("End");
        await page.keyboard.type(" /signer");
        await expect(documentEditor).toContainText(`${sentence} /signer`);
        const slashMenu = page
          .getByRole("listbox")
          .filter({ hasText: "Esc to close" });
        await expect(
          slashMenu.getByRole("option", { name: "Make field", selected: true }),
        ).toBeVisible();
        await expect(documentEditor).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(slashMenu).toBeHidden();
        await expect(documentEditor).toContainText(`${sentence} {{ signer }}`);
        await expect(documentEditor).not.toContainText("/signer");

        await page.keyboard.press("End");
        await page.keyboard.insertText(editToken);
        await expect(
          page.locator(".layout-run-text", { hasText: editToken.trim() }),
        ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_20_SECONDS_MS });

        const field = "counterparty";
        await page.keyboard.insertText(` ${field}`);
        for (const _letter of field) {
          await page.keyboard.press("Shift+ArrowLeft");
        }
        await page
          .getByRole("button", { name: "Make field", exact: true })
          .click();
        const marker = `{{ ${field} }}`;
        await expect(documentEditor).toContainText(marker);
        await expect(
          page.locator('[data-slot="inspector"]').getByRole("button", {
            name: "Save as recipe",
            exact: true,
          }),
        ).toBeVisible();

        await page.getByRole("button", { exact: true, name: "Insert" }).click();
        await page
          .getByRole("menuitem", { exact: true, name: "Condition" })
          .click();
        await expect(documentEditor).toBeFocused();
        await expect(documentEditor).toContainText("{% if condition %}");
        await page.keyboard.insertText(conditionName);
        await expect(documentEditor).toContainText(`{% if ${conditionName} %}`);

        const saveButton = page.getByRole("button", {
          exact: true,
          name: "Save",
        });
        const saveCompleted = page.getByRole("heading", {
          exact: true,
          name: "Template saved",
        });
        const saveResponse = page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname.endsWith(
              `/v1/templates/${template.id}/document`,
            ),
          { timeout: 45_000 },
        );
        await saveButton.click();
        expect((await saveResponse).ok()).toBe(true);
        // The response event precedes Eden response parsing and the page's
        // dirty-state reconciliation. The success toast is the explicit product
        // signal that the save action (including deferred clause renames) won.
        await expect(saveCompleted).toBeVisible();
        await expect(saveButton).toHaveCount(0);

        const saved = await readSavedTemplate(request, template.id);
        expect(saved.fieldCount).toBeGreaterThanOrEqual(2);
        for (const token of [
          "{{ signer | text }}",
          editToken.trim(),
          `{{ ${field} | text }}`,
          `{% if ${conditionName} %}`,
          "{% endif %}",
          "Used to verify upload + inspector rendering.",
        ]) {
          expect(
            saved.text.split(token),
            `Expected exactly one ${token} in the saved DOCX`,
          ).toHaveLength(2);
        }

        // The open template is in the URL, so the reload lands back in its
        // Studio rather than on the list.
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page).toHaveURL(
          `/knowledge/templates?template=${template.id}`,
        );

        await expect(
          page.locator(".layout-run-text", { hasText: editToken.trim() }),
        ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS });
        await expect(documentEditor).toContainText("{{ signer | text }}");
        await expect(documentEditor).toContainText(`{{ ${field} | text }}`);
        await expect(documentEditor).toContainText(`{% if ${conditionName} %}`);
      } finally {
        if (templateId !== null) {
          await apiDelete(request, `/templates/${templateId}`);
        }
      }
    },
  );
});
