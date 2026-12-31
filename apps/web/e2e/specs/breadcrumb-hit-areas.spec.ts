import type { APIRequestContext, Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDelete, apiGet, apiPost, apiUploadDocx } from "../helpers/api";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_2_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");
const LONG_NAME =
  "Supply agreement for the northern warehouse and its two extensions";
const PHONE_WIDTH = 390;
const NARROW_PHONE_WIDTH = 360;
const WIDTHS = [1440, 1024, 800, PHONE_WIDTH] as const;

/** A crumb of a header that has left the page gives up in time to read again. */
const CRUMB_ACTION = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_2_SECONDS_MS };

const createdSkillSchema = v.object({ id: v.string() });
const skillCopySchema = v.object({ copyVersion: v.string() });

/** Controls of one crumb that a click at their centre would not reach. */
const unreachableControls = (crumb: Element) =>
  [...crumb.querySelectorAll("a, button")].flatMap((control) => {
    const box = control.getBoundingClientRect();
    const hit = document.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    );
    const isReached = box.width > 0 && hit !== null && control.contains(hit);
    return isReached
      ? []
      : [
          `${control.getAttribute("aria-label") ?? control.textContent} (${Math.round(box.width)}x${Math.round(box.height)})`,
        ];
  });

/**
 * Pairs of controls in one crumb whose boxes cover each other. A name and its
 * own arrow may: the arrow stands on the blank after a shortened name, and
 * `expectArrowBesideName` holds the two apart by what is drawn.
 */
const overlappingControls = (crumb: Element) => {
  const controls = [...crumb.querySelectorAll("a, button")].map((control) => ({
    box: control.getBoundingClientRect(),
    name: control.getAttribute("aria-label") ?? control.textContent,
    pair: control.closest("[data-slot=name-with-switcher]"),
  }));
  return controls.flatMap((one, index) =>
    controls
      .slice(index + 1)
      .filter(
        (other) =>
          (one.pair === null || one.pair !== other.pair) &&
          Math.min(one.box.right, other.box.right) -
            Math.max(one.box.left, other.box.left) >
            0.5,
      )
      .map((other) => `${one.name} / ${other.name}`),
  );
};

type PaintedRow = {
  /** The arrow's own first and last column. */
  arrow: { end: number; start: number };
  png: string;
};

/** The empty columns on both sides of the arrow, up to the next paint. */
const emptyBesideArrow = async ({ arrow, png }: PaintedRow) => {
  const bytes = Uint8Array.from(atob(png), (byte) => byte.codePointAt(0) ?? 0);
  const image = await createImageBitmap(new Blob([bytes]));
  const canvas = new OffscreenCanvas(image.width, image.height);
  const pen = canvas.getContext("2d");
  if (pen === null) {
    return null;
  }
  pen.drawImage(image, 0, 0);
  const { data } = pen.getImageData(0, 0, image.width, image.height);
  const lightness = (x: number, y: number) => {
    const at = (y * image.width + x) * 4;
    return ((data[at] ?? 0) + (data[at + 1] ?? 0) + (data[at + 2] ?? 0)) / 3;
  };
  const isPainted = (x: number) => {
    const column = Array.from({ length: image.height }, (_, y) =>
      lightness(x, y),
    );
    return Math.max(...column) - Math.min(...column) > 40;
  };
  const count = (from: number, step: -1 | 1) => {
    let empty = 0;
    for (let x = from; x >= 0 && x < image.width && !isPainted(x); x += step) {
      empty += 1;
    }
    return empty;
  };
  return {
    after: count(Math.ceil(arrow.end) + 1, 1) + 1,
    before: count(Math.floor(arrow.start) - 1, -1),
  };
};

/** Whether a tap on either end of the drawn arrow reaches its button. */
const takesTapsOnItsArrow = (button: Element) => {
  const arrow = button.querySelector("svg path")?.getBoundingClientRect();
  if (arrow === undefined) {
    return false;
  }
  const middle = arrow.top + arrow.height / 2;
  return [arrow.left + 1, arrow.right - 1].every((x) =>
    button.contains(document.elementFromPoint(x, middle)),
  );
};

/** The arrow reads as part of the name before it, not of the next button. */
const expectArrowBesideName = async (page: Page, switcher: string) => {
  const trail = page.getByRole("navigation", { name: "Breadcrumb" });
  const button = trail.getByRole("button", { exact: true, name: switcher });
  const row = await page
    .locator("header")
    .filter({ has: trail })
    .boundingBox(CRUMB_ACTION);
  const arrow = await button.locator("svg path").boundingBox(CRUMB_ACTION);
  expect(row).not.toBeNull();
  expect(arrow).not.toBeNull();
  if (row === null || arrow === null) {
    return;
  }
  const image = await page.screenshot({
    clip: {
      height: arrow.height + 2 * ROW_BAND_PX,
      width: row.width,
      x: row.x,
      y: arrow.y - ROW_BAND_PX,
    },
    scale: "css",
  });
  const empty = await page.evaluate(emptyBesideArrow, {
    arrow: { end: arrow.x + arrow.width - row.x, start: arrow.x - row.x },
    png: image.toString("base64"),
  });
  expect(empty?.before, "from the name to the arrow").toBeGreaterThan(1);
  expect(empty?.before, "from the name to the arrow").toBeLessThan(8);
  expect(empty?.after, "from the arrow to the next").toBeGreaterThan(11);
  expect(await button.evaluate(takesTapsOnItsArrow, undefined)).toBe(true);
};

/** Above and below the arrow: enough for the letters and the dots beside it. */
const ROW_BAND_PX = 5;

/** The sheet fills the phone; its Back returns to the page. */
const closePhoneSheet = async (page: Page) => {
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { exact: true, name: "Back" }).click();
  await expect(sheet).toBeHidden();
};

const expectSeparateHitAreas = async (
  page: Page,
  switcher: string,
  /** On a phone a document's pane is a sheet over the page and its header. */
  phonePane: "closed" | "sheet" = "closed",
) => {
  const trail = page.getByRole("navigation", { name: "Breadcrumb" });
  await expect(
    trail.getByRole("button", { exact: true, name: switcher }),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  for (const width of WIDTHS) {
    await page.setViewportSize({ height: 800, width });
    if (width === PHONE_WIDTH && phonePane === "sheet") {
      await closePhoneSheet(page);
    }
    // Crossing a breakpoint mounts another header, so read the crumbs and their
    // boxes again until one mounted header answers for all of them.
    await expect(async () => {
      const crumbs = await trail
        .locator('[data-slot="breadcrumb-item"]:visible')
        .all();
      expect(crumbs.length).toBeGreaterThan(0);
      for (const crumb of crumbs) {
        // A caret may show only while the pointer is on its crumb.
        await crumb.hover(CRUMB_ACTION);
        expect(
          await crumb.evaluate(overlappingControls, undefined, CRUMB_ACTION),
          `controls that overlap at ${width} px`,
        ).toEqual([]);
        expect(
          await crumb.evaluate(unreachableControls, undefined, CRUMB_ACTION),
          `controls out of reach at ${width} px`,
        ).toEqual([]);
      }
      // The last crumb is the one the pointer is still on.
      await expectArrowBesideName(page, switcher);
    }).toPass({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS });
  }
};

test("a chat's name and its switcher have separate hit areas", async ({
  page,
}) => {
  await page.goto(`/chat/${randomUUID()}`, { waitUntil: "commit" });
  await expectSeparateHitAreas(page, "Switch chat");
});

test("a matter's name and its switcher have separate hit areas", async ({
  page,
  request,
}) => {
  const workspace = await createTestWorkspace(request, LONG_NAME);
  try {
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      workspace.id,
      workspace.filePropertyId,
      {
        buffer: await readFile(DOCX_PATH),
        mimeType: DOCX_MIME_TYPE,
        name: `${LONG_NAME}.docx`,
      },
    );
    const matter = `/workspaces/${workspace.id}/${workspace.viewId}`;
    await page.goto(matter, { waitUntil: "commit" });
    await expectSeparateHitAreas(page, "Switch matter");

    await page.setViewportSize({ height: 800, width: WIDTHS[0] });
    await page.goto(`${matter}/document?entity=${entityId}&field=${fieldId}`, {
      waitUntil: "commit",
    });
    await expectSeparateHitAreas(page, "Switch document", "sheet");
  } finally {
    await deleteTestWorkspace(request, workspace.id);
  }
});

test("a skill's names and its file switcher have separate hit areas", async ({
  page,
  request,
}) => {
  await withSkillFile(request, async ({ filePage, skillPage }) => {
    await page.goto(skillPage, { waitUntil: "commit" });
    await expectSeparateHitAreas(page, "Switch file");

    await page.setViewportSize({ height: 800, width: WIDTHS[0] });
    await page.goto(filePage, { waitUntil: "commit" });
    await expectSeparateHitAreas(page, "Switch file");
  });
});

test.describe("on touch", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { height: 800, width: PHONE_WIDTH },
  });

  test("a name and its switcher stay together", async ({ page, request }) => {
    await withSkillFile(request, async ({ filePage, skillPage }) => {
      for (const [address, switcher] of [
        [filePage, "Switch file"],
        [skillPage, "Switch file"],
        [`/chat/${randomUUID()}`, "Switch chat"],
      ] as const) {
        await page.goto(address, { waitUntil: "commit" });
        for (const width of [PHONE_WIDTH, NARROW_PHONE_WIDTH]) {
          await page.setViewportSize({ height: 800, width });
          await expect(async () => {
            await expectArrowBesideName(page, switcher);
          }).toPass({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
        }
      }
    });
  });
});

type SkillFilePages = { filePage: string; skillPage: string };

const withSkillFile = async (
  request: APIRequestContext,
  check: (pages: SkillFilePages) => Promise<void>,
) => {
  const { id } = v.parse(
    createdSkillSchema,
    await apiPost(request, "/skills", {
      body: "Read it.",
      description: "Checks an agreement.",
      name: `Agreement review ${randomUUID().slice(0, 8)}`,
      scope: "private",
    }),
  );
  try {
    const { copyVersion } = v.parse(
      skillCopySchema,
      await apiGet(request, `/skills/${id}?state=draft`),
    );
    const file = `references/${LONG_NAME.toLowerCase().replaceAll(" ", "-")}.md`;
    await apiPost(request, `/skills/${id}/resources`, {
      content: "Check the notice period.",
      expectedCopyVersion: copyVersion,
      path: file,
    });
    const skillPage = `/knowledge/tools/skills/${id}`;
    await check({
      filePage: `${skillPage}?file=${encodeURIComponent(file)}`,
      skillPage,
    });
  } finally {
    await apiDelete(request, `/skills/${id}`);
  }
};
