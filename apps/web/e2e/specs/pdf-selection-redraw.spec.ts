import type { APIRequestContext, Page } from "@playwright/test";
import { panic } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiUploadDocx } from "../helpers/api";
import { textPdf } from "../helpers/pdf";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const TERM = "The lease ends on the last day of June.";
const LINES = ["Lease agreement", TERM, "The tenant pays the rent monthly."];

/** How far, in shares of the page, a place may move by rounding to pixels. */
const PLACE_DIGITS = 2;

/**
 * Where the selected words, the mark on them and the text layer lie, in shares
 * of the page, so that places taken at different sizes compare.
 */
const readPlaces = async (page: Page) =>
  await page.evaluate(() => {
    const selection = document.getSelection();
    const sheet = document.querySelector("[data-page-id]");
    const layer = document.querySelector("[data-text-layer]");
    const canvas = sheet?.querySelector("canvas");
    if (!selection || !sheet || !layer || !canvas) {
      return null;
    }
    const outer = sheet.getBoundingClientRect();
    const share = (box: DOMRect | undefined) =>
      box && [
        (box.left - outer.left) / outer.width,
        (box.top - outer.top) / outer.height,
        (box.right - outer.left) / outer.width,
        (box.bottom - outer.top) / outer.height,
      ];
    return {
      drawnWidth: canvas.width,
      layer: share(layer.getBoundingClientRect()) ?? [],
      mark:
        share(
          document
            .querySelector("[data-document-mark-id]")
            ?.getBoundingClientRect(),
        ) ?? [],
      selected:
        selection.rangeCount === 0
          ? []
          : (share(selection.getRangeAt(0).getBoundingClientRect()) ?? []),
      words: selection.toString(),
    };
  });

type Places = NonNullable<Awaited<ReturnType<typeof readPlaces>>>;

const settledPlaces = async (page: Page): Promise<Places> =>
  (await readPlaces(page)) ?? panic("No PDF page is shown");

const expectSamePlace = (now: number[], before: number[]) => {
  expect(now).toHaveLength(before.length);
  for (const [index, share] of before.entries()) {
    expect(now.at(index)).toBeCloseTo(share, PLACE_DIGITS);
  }
};

/** Does `change`, waits until the page is drawn anew, and reads the places. */
const afterRedraw = async (page: Page, change: () => Promise<void>) => {
  const { drawnWidth } = await settledPlaces(page);
  await change();
  await expect
    .poll(async () => (await readPlaces(page))?.drawnWidth)
    .not.toBe(drawnWidth);
  return await settledPlaces(page);
};

test.describe("selected words of a PDF", () => {
  let workspace: TestWorkspace | null = null;

  test.beforeEach(async ({ request }) => {
    workspace = await createTestWorkspace(request, "pdf-selection-redraw");
  });

  test.afterEach(async ({ page, request }, testInfo) => {
    if (workspace === null) {
      return;
    }
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
    workspace = null;
  });

  test("switch between keyboard and pointer focus in the same viewport", async ({
    page,
    request,
  }) => {
    await openLease({ matter: created(workspace), page, request });
    const viewport = page.locator(
      '[data-pdf-viewport] > [data-slot="scroll-area-viewport"]',
    );
    const focusVisible = async () =>
      await viewport.evaluate((node) => node.matches(":focus-visible"));
    const gutter = { position: { x: 10, y: 100 } };
    await viewport.click(gutter);
    await page.keyboard.press("ArrowDown");
    expect(await focusVisible()).toBe(true);
    await viewport.click(gutter);
    await expect(viewport).toBeFocused();
    expect(await focusVisible()).toBe(false);
    await page.keyboard.press("ArrowUp");
    expect(await focusVisible()).toBe(true);
  });

  test("keep the PDF lettering on focus and stay on one line while typing", async ({
    page,
    request,
  }) => {
    await openLease({ matter: created(workspace), page, request });
    await page.locator("[data-text-layer] span", { hasText: TERM }).click();
    const draft = page.locator("[data-pdf-edit] textarea");
    await expect(draft).toHaveValue(TERM);
    await expect(draft).toHaveCSS("color", "rgba(0, 0, 0, 0)");
    await expect(draft).toHaveCSS("margin-left", "0px");
    await draft.fill(TERM.repeat(2));
    await expect(draft).not.toHaveCSS("color", "rgba(0, 0, 0, 0)");
    await expect(draft).toHaveCSS("font-family", /Arial|Liberation Sans/u);
    await expect(draft).toHaveCSS("font-size", "14px");
    expect(
      await draft.evaluate((node) => node.scrollHeight <= node.clientHeight),
    ).toBe(true);
    await draft.press("Escape");
    await expect(draft).toBeHidden();
  });

  test("stay selected when the page is drawn at another size", async ({
    page,
    request,
  }) => {
    await expectWordsKept({ matter: created(workspace), page, request });
  });

  test("stay selected on a turned page drawn at another size", async ({
    page,
    request,
  }) => {
    await expectWordsKept({
      matter: created(workspace),
      page,
      request,
      rotation: 90,
    });
  });

  test("are marked in their place after a zoom", async ({ page, request }) => {
    const { mark, selectLine } = await openLease({
      matter: created(workspace),
      page,
      request,
    });
    await selectLine();
    const { selected, words } = await zoomIn(page);
    expect(words).toBe(TERM);
    await mark();
    expectSamePlace((await settledPlaces(page)).mark, selected);

    const reset = await afterRedraw(page, async () => {
      await page.getByRole("button", { name: "Reset zoom" }).click();
    });
    expectSamePlace(reset.mark, selected);
  });
});

const created = (workspace: TestWorkspace | null) =>
  workspace ?? panic("Test workspace was not created");

const zoomIn = async (page: Page) =>
  await afterRedraw(page, async () => {
    await page.locator("[data-page-id]").first().hover();
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -300);
    await page.keyboard.up("Control");
  });

type OpenLeaseOptions = {
  matter: TestWorkspace;
  page: Page;
  request: APIRequestContext;
  rotation?: 0 | 90;
};

const openLease = async ({
  matter,
  page,
  request,
  rotation = 0,
}: OpenLeaseOptions) => {
  const { entityId, fieldId } = await apiUploadDocx(
    request,
    matter.id,
    matter.filePropertyId,
    {
      name: "lease.pdf",
      mimeType: PDF_MIME_TYPE,
      buffer: textPdf([LINES], { rotation }),
    },
  );
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(
    `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`,
    { waitUntil: "domcontentloaded" },
  );
  const line = page
    .locator("[data-text-layer]")
    .locator("span", { hasText: TERM });
  await expect(line).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
  });
  const selectLine = async () => {
    await line.evaluate((element) => {
      document.getSelection()?.selectAllChildren(element);
    });
  };
  const mark = async () => {
    // A strong zoom may move the words out of view, which hides their bar.
    await line.scrollIntoViewIfNeeded();
    await page
      .getByRole("button", { exact: true, name: "Yellow" })
      .click({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
    await expect(page.locator("[data-document-mark-id]")).toHaveCount(1);
  };
  return { mark, selectLine };
};

const expectWordsKept = async (options: OpenLeaseOptions) => {
  const { page } = options;
  const { mark, selectLine } = await openLease(options);
  await selectLine();
  await mark();
  await selectLine();

  const before = await settledPlaces(page);
  expect(before.words).toBe(TERM);
  const narrower = await afterRedraw(page, async () => {
    await page.setViewportSize({ width: 1000, height: 900 });
  });
  const zoomed = await zoomIn(page);
  expect(zoomed.drawnWidth).toBeGreaterThan(narrower.drawnWidth * 2);

  for (const places of [narrower, zoomed]) {
    expect(places.words).toBe(TERM);
    expectSamePlace(places.selected, before.selected);
    expectSamePlace(places.mark, before.mark);
    // The words still cover the picture they belong to.
    expectSamePlace(places.layer, [0, 0, 1, 1]);
  }
};
