import type { Page } from "@playwright/test";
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

/** Pairs of controls in one crumb whose boxes cover each other. */
const overlappingControls = (crumb: Element) => {
  const controls = [...crumb.querySelectorAll("a, button")].map((control) => ({
    box: control.getBoundingClientRect(),
    name: control.getAttribute("aria-label") ?? control.textContent,
  }));
  return controls.flatMap((one, index) =>
    controls
      .slice(index + 1)
      .filter(
        (other) =>
          Math.min(one.box.right, other.box.right) -
            Math.max(one.box.left, other.box.left) >
          0.5,
      )
      .map((other) => `${one.name} / ${other.name}`),
  );
};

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
    }).toPass({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS });
  }
};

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
    const skill = `/knowledge/tools/skills/${id}`;
    await page.goto(skill, { waitUntil: "commit" });
    await expectSeparateHitAreas(page, "Switch file");

    await page.setViewportSize({ height: 800, width: WIDTHS[0] });
    await page.goto(`${skill}?file=${encodeURIComponent(file)}`, {
      waitUntil: "commit",
    });
    await expectSeparateHitAreas(page, "Switch file");
  } finally {
    await apiDelete(request, `/skills/${id}`);
  }
});
