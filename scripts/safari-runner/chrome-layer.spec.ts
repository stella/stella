// How long a PDF's selectable text takes to stand after a change of place.
import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { appendFileSync } from "node:fs";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiUploadDocx } from "../../apps/web/e2e/helpers/api";
import { readDocumentHistory } from "../../apps/web/e2e/helpers/docx";
import { textPdf } from "../../apps/web/e2e/helpers/pdf";
import { openSavedView } from "../../apps/web/e2e/helpers/saved-views";
import { expect, test } from "../../apps/web/e2e/helpers/test";
import { createTestWorkspace } from "../../apps/web/e2e/helpers/workspace";
import messages from "../../apps/web/src/i18n/langs/en.json" with { type: "json" };

const ready = { timeout: 45_000 };
const WATCH_MS = 10_000;
const SHOTS = process.env["OUT_DIR"] ?? panic("OUT_DIR");

/** Every frame in which the page's text or its picture changed, in ms. */
const watch = async (page: Page) =>
  await page.evaluate(
    async (length) =>
      await new Promise<string[]>((resolve) => {
        let start: number | undefined;
        const changes: string[] = [];
        let last = "";
        const frame = (time: number) => {
          start ??= time;
          const now = time - start;
          const lines = [
            ...document.querySelectorAll("[data-text-layer] span"),
          ].filter((span) => /Rent \d+/u.test(span.textContent));
          const state = `${/\/document/u.test(location.pathname) ? "main" : "side"} text ${lines.length} layers ${document.querySelectorAll("[data-text-layer]").length} pictures ${[...document.querySelectorAll("canvas")].filter((canvas) => canvas.width > 300).length}`;
          if (state !== last) {
            changes.push(`${Math.round(now)}: ${state}`);
            last = state;
          }
          if (now < length) {
            requestAnimationFrame(frame);
            return;
          }
          resolve(changes);
        };
        requestAnimationFrame(frame);
      }),
    WATCH_MS,
  );

for (const round of [1, 2, 3]) {
  for (const edited of [false, true]) {
    test(`text layer, ${edited ? "after an edit" : "no edit"}, ${round}`, async ({
      page,
      request,
    }, { project, title }) => {
      const matter = await createTestWorkspace(request, "layer");
      const file = await apiUploadDocx(
        request,
        matter.id,
        matter.filePropertyId,
        {
          name: "Rent.pdf",
          mimeType: PDF_MIME_TYPE,
          buffer: textPdf([["Rent 120"]]),
        },
      );
      const note = (words: string) => {
        appendFileSync(
          `${SHOTS}/chrome-layer.txt`,
          `${project.name}, ${title}: ${words}\n`,
        );
      };
      const line = page.locator("[data-text-layer] span", {
        hasText: /Rent \d+/u,
      });
      await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
        waitUntil: "domcontentloaded",
      });
      await openSavedView(page, "Table", ready);
      await page
        .getByRole("grid")
        .getByRole("button", { exact: true, name: "Rent.pdf" })
        .click(ready);
      await page
        .locator('[data-slot="inspector-dock"]')
        .getByRole("button", { name: messages.inspector.moveToMain })
        .first()
        .click(ready);
      await expect(page).toHaveURL(/\/document\?/u, ready);
      const swap = page
        .getByRole("button", {
          name: messages.inspector.swapViews,
          exact: true,
        })
        .first();
      await page
        .locator('[data-slot="inspector-rail"]')
        .getByRole("button", { name: /^(?:New chat|Open chat)$/u })
        .first()
        .click(ready);
      await expect(swap).toBeVisible(ready);
      if (edited) {
        await line.first().click(ready);
        const box = page.locator("[data-pdf-edit] textarea").first();
        await box.fill("Rent 210", ready);
        await box.press("Enter");
      }
      const out = watch(page);
      await swap.click(ready);
      note(`to the side: ${(await out).join(" | ")}`);
      await expect(page).toHaveURL(/\/chat\//u, ready);
      await expect(line).toHaveCount(1, ready);
      const back = watch(page);
      await swap.click(ready);
      note(`back: ${(await back).join(" | ")}`);
      await page.screenshot({
        path: `${SHOTS}/layer-${project.name}-${edited ? "edit" : "none"}-${round}.png`,
      });
      const { versions } = await readDocumentHistory(
        request,
        `/entities/${matter.id}/entity/${file.entityId}`,
      );
      note(
        `at the end text ${await line.count()}, versions ${versions.length}`,
      );
      await expect(line).toHaveCount(1, ready);
    });
  }
}
