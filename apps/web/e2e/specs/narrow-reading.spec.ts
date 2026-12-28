import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { devices } from "@stll/playwright-tools/devices";

import { apiUploadDocx } from "../helpers/api";
import {
  DOCKED_CHAT_CATALOGUE_PACK,
  DOCKED_CHAT_CATALOGUE_PACKS,
  DOCKED_CHAT_CATALOGUE_TEMPLATE,
} from "../helpers/docked-chat-page-payloads";
import { globalSearchDialog } from "../helpers/global-search";
import { textPdf } from "../helpers/pdf";
import { apiJson, respond } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

const viewport = { width: 390, height: 844 };
const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

test.use({ viewport });

test("the full document opens with both edges of the PDF in view", async ({
  page,
  request,
}, testInfo) => {
  const matter = await createTestWorkspace(request, "reading-width");
  try {
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        name: "Agreement.pdf",
        mimeType: PDF_MIME_TYPE,
        buffer: textPdf([
          ["This agreement applies through the last day of the calendar year."],
        ]),
      },
    );
    await page.goto(
      `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`,
      { waitUntil: "commit" },
    );
    const sheet = page.locator("[data-page-id] canvas").first();
    await expect(sheet).toBeVisible(ready);
    await expect(sheet).toBeInViewport({ ratio: 1 });
    // The viewer must also start observing while the whole page fits.
    await page.setViewportSize({
      width: viewport.height,
      height: viewport.width,
    });
    await page.reload({ waitUntil: "commit" });
    await expect(sheet).toBeVisible(ready);
    // In landscape the side panels can share the window with the document.
    // Wait for the backing bitmap too, since the old canvas stretches first.
    const expectFit = async (zoom: number) => {
      await expect
        .poll(
          async () =>
            await sheet.evaluate((canvas, level) => {
              const pane = canvas.closest('[data-slot="scroll-area-viewport"]');
              if (!(canvas instanceof HTMLCanvasElement) || !pane) {
                return false;
              }
              const target = Math.min(768, pane.clientWidth - 2 * 16) * level;
              const css = canvas.getBoundingClientRect().width;
              return (
                Math.abs(css - target) < 1 &&
                Math.abs(canvas.width - target * window.devicePixelRatio) <= 1
              );
            }, zoom),
          ready,
        )
        .toBe(true);
    };
    await expectFit(1);
    const zoomOut = page.getByRole("button", { name: "Zoom out", exact: true });
    await zoomOut.click();
    await expectFit(0.8);
    await page.setViewportSize(viewport);
    await expectFit(0.8);
    // An open metadata panel becomes a sheet when the screen turns.
    const zoomIn = page.getByRole("button", { name: "Zoom in", exact: true });
    const close = page.getByRole("button", { name: "Close", exact: true });
    await expect(zoomIn.or(close).first()).toBeVisible(ready);
    if (await close.isVisible()) {
      await close.click();
    }
    await zoomIn.click();
    await expectFit(1);
    await expect(sheet).toBeInViewport({ ratio: 1 });
  } finally {
    await deleteTestWorkspace(request, matter.id, {
      leave: { page, testInfo },
    });
  }
});

test("both ways to continue after joining fit the screen", async ({ page }) => {
  await page.goto("/auth/joined", { waitUntil: "commit" });
  const browser = page.getByRole("button", {
    name: "Open in the browser",
    exact: true,
  });
  await expect(browser).toBeVisible(ready);
  await expect(browser).toBeInViewport({ ratio: 1 });
  await expect(page.locator('[data-step-action="primary"]')).toBeInViewport({
    ratio: 1,
  });
});

test.describe("joining on a phone", () => {
  test.use({ hasTouch: true, userAgent: devices["iPhone 13"].userAgent });

  test("opens stella without offering a desktop installer", async ({
    page,
  }) => {
    await page.goto("/auth/joined", { waitUntil: "commit" });
    const open = page.getByRole("button", { name: "Open stella", exact: true });
    await expect(open).toBeInViewport({ ratio: 1, ...ready });
    await expect(page.locator('[data-step-action="secondary"]')).toHaveCount(0);
    await open.click();
    await expect(page).toHaveURL(/\/workspaces\/?$/u, ready);
  });
});

test("empty search shows its complete prompt beside the controls", async ({
  page,
}) => {
  await page.goto("/workspaces", { waitUntil: "commit" });
  await page.locator('[data-sidebar="trigger"]').first().click(ready);
  await page
    .locator('[data-sidebar="sidebar"][data-mobile="true"]')
    .getByRole("button", { name: /^Search/u })
    .first()
    .click(ready);
  const prompt = globalSearchDialog(page).getByText("Search…", { exact: true });
  await expect(prompt).toBeVisible(ready);
  expect(
    await prompt.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
});

for (const width of [viewport.width, 1440]) {
  test(`tool details and action follow the description at ${String(width)}px`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width, height: viewport.height });
    await context.clearCookies();
    await page.goto("/knowledge/tools/ares", { waitUntil: "commit" });
    const add = page.getByRole("button", {
      name: "Add to stella",
      exact: true,
    });
    await expect(add).toBeEnabled(ready);
    const description = page.getByText(
      "This is a built-in stella capability.",
      {
        exact: false,
      },
    );
    const details = page.getByRole("heading", { name: "Details", exact: true });
    const descriptionEnd = await description.evaluate(
      (node) => node.getBoundingClientRect().bottom,
    );
    const detailsStart = await details.evaluate(
      (node) => node.getBoundingClientRect().top,
    );
    const detailsEnd = await page
      .locator("section")
      .filter({ has: details })
      .evaluate((node) => node.getBoundingClientRect().bottom);
    await expect(add).toBeInViewport({ ratio: 1 });
    await expect(page.locator("footer").filter({ has: add })).toHaveCSS(
      "border-top-width",
      "0px",
    );
    const actionStart = await add.evaluate(
      (node) => node.getBoundingClientRect().top,
    );
    expect(detailsStart).toBeGreaterThan(descriptionEnd);
    expect(detailsStart - descriptionEnd).toBeLessThan(80);
    expect(actionStart).toBeGreaterThan(detailsEnd);
    expect(actionStart - detailsEnd).toBeLessThan(80);
  });
}

test("a catalogue template names its legal area in the list", async ({
  page,
}) => {
  const path = "/v1/public/knowledge/template-packs";
  const legalArea = "Commercial contracts";
  await page.route(
    ({ pathname }) => pathname === path,
    async (route) => {
      await respond(
        route,
        apiJson(
          "v1/public/knowledge/template-packs",
          "get",
          DOCKED_CHAT_CATALOGUE_PACKS,
        ),
      );
    },
  );
  await page.route(
    ({ pathname }) => pathname === `${path}/${DOCKED_CHAT_CATALOGUE_PACK.id}`,
    async (route) => {
      await respond(
        route,
        apiJson("v1/public/knowledge/template-packs/:packId", "get", {
          ...DOCKED_CHAT_CATALOGUE_PACK,
          legalAreas: [legalArea],
          templates: [{ ...DOCKED_CHAT_CATALOGUE_TEMPLATE, legalArea }],
        }),
      );
    },
  );
  await page.goto("/knowledge/templates/catalogue", { waitUntil: "commit" });
  const row = page
    .getByRole("listitem")
    .filter({ hasText: DOCKED_CHAT_CATALOGUE_TEMPLATE.title });
  await expect(row.getByText(legalArea, { exact: true })).toBeVisible(ready);
});
