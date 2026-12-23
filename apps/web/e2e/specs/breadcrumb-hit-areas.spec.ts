import type { Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  apiDelete,
  apiGet,
  apiPost,
  apiPut,
  apiUploadDocx,
} from "../helpers/api";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");
const LONG_NAME =
  "Supply agreement for the northern warehouse and its two extensions";
const WIDTHS = [1440, 1024, 800, 390] as const;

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

const expectSeparateHitAreas = async (page: Page, switcher: string) => {
  const trail = page.getByRole("navigation", { name: "Breadcrumb" });
  await expect(
    trail.getByRole("button", { exact: true, name: switcher }),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  for (const width of WIDTHS) {
    await page.setViewportSize({ height: 800, width });
    const crumbs = await trail
      .locator('[data-slot="breadcrumb-item"]:visible')
      .all();
    expect(crumbs.length).toBeGreaterThan(0);
    for (const crumb of crumbs) {
      // A caret may show only while the pointer is on its crumb.
      await crumb.hover();
      await expect
        .poll(async () => await crumb.evaluate(overlappingControls), {
          message: `controls that overlap at ${width} px`,
        })
        .toEqual([]);
      await expect
        .poll(async () => await crumb.evaluate(unreachableControls), {
          message: `controls out of reach at ${width} px`,
        })
        .toEqual([]);
    }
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
    await expectSeparateHitAreas(page, "Switch document");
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
    await apiPut(request, `/skills/${id}/resources`, {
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
