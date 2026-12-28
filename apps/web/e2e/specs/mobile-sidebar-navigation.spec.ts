import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDelete, apiUploadTemplate, apiWrite } from "../helpers/api";
import { waitForStableGeometry } from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

// A phone-sized, touch viewport: below `md` the sidebar is a sheet over the
// page rather than a column beside it.
test.use({
  hasTouch: true,
  isMobile: true,
  viewport: { width: 390, height: 844 },
});

test("phone sidebar closes once a matter it opened has loaded", async ({
  page,
  request,
}, testInfo) => {
  const label = "mobile-sidebar-navigation";
  const workspace = await createTestWorkspace(request, label);
  const workspaceName = workspace.name;

  try {
    // Visit the matter once so it is listed among the sidebar's recents.
    await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
      waitUntil: "commit",
    });
    await expect(page.getByText(workspaceName).first()).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await page.goto("/contacts", { waitUntil: "commit" });

    const sheet = page.locator('[data-sidebar="sidebar"][data-mobile="true"]');
    await page.locator('[data-sidebar="trigger"]').first().tap();
    await expect(sheet).toBeVisible();

    await sheet.getByRole("link", { name: workspaceName }).tap();

    await expect(page).toHaveURL(
      new RegExp(`/workspaces/${workspace.id}(/|$)`, "u"),
    );
    await expect(sheet).toBeHidden();
  } finally {
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
  }
});

const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");
const CONTROLS =
  "button, [data-slot=input-group], [data-slot=segmented-icon-toggle], [data-slot=toggle-group]";

/** A row's controls as drawn: a control inside another one (a tray's items, a
 *  field's clear action) is part of it, and a hidden one is not there. */
const drawnControls = (row: Element, selector: string) =>
  [...row.querySelectorAll(selector)]
    .filter((control) => {
      const outer = control.parentElement?.closest(selector);
      return (
        control.getBoundingClientRect().width > 0 &&
        (outer === null || outer === undefined || !row.contains(outer))
      );
    })
    .map((control) => {
      const { height, left } = control.getBoundingClientRect();
      return { height: Math.round(height * 10) / 10, left };
    });

test("library filters align with the toolbar and show one chosen category", async ({
  page,
  request,
}) => {
  const template = await apiUploadTemplate(request, {
    file: {
      buffer: await readFile(DOCX_PATH),
      mimeType: DOCX_MIME_TYPE,
      name: "supply.docx",
    },
    name: "Supply agreement",
  });
  const clause = await apiWrite(request, {
    body: {
      body: [{ text: "Each party bears its own costs." }],
      title: "Costs",
    },
    method: "put",
    path: "v1/clauses",
  });
  try {
    const url = "/knowledge/templates";
    await page.goto(url, { waitUntil: "commit" });
    const categories = page.locator("[data-slot=category-filter-bar]");
    await expect(categories.getByRole("button").first()).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await waitForStableGeometry(page, categories);

    const above = await page
      .locator("[data-slot=templates-toolbar]")
      .evaluate(drawnControls, CONTROLS);
    const below = await categories.evaluate(drawnControls, CONTROLS);
    expect(above.length, url).toBeGreaterThan(1);
    expect(below.length, url).toBeGreaterThan(0);
    expect(
      new Set([...above, ...below].map(({ height }) => height)),
      `${url}: one control height`,
    ).toHaveProperty("size", 1);
    expect(below.at(0)?.left, `${url}: one left edge`).toBe(above.at(0)?.left);
    await expect(
      categories.getByRole("button", { pressed: true }),
      `${url}: one chosen category`,
    ).toHaveCount(1);

    await page.goto("/knowledge/clauses", { waitUntil: "commit" });
    const toolbar = page.locator("[data-slot=clause-list-toolbar]");
    const filter = toolbar
      .locator("[data-slot=clause-list-filter]")
      .getByRole("button");
    await expect(filter).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await waitForStableGeometry(page, toolbar);
    const controls = await toolbar.evaluate(drawnControls, CONTROLS);
    expect(controls.length).toBeGreaterThan(1);
    expect(new Set(controls.map(({ height }) => height))).toHaveProperty(
      "size",
      1,
    );
    await filter.click();
    const menu = page.locator("[data-slot=category-sidebar]");
    await expect(menu.getByRole("button", { pressed: true })).toHaveCount(1);
    await expect(menu.getByRole("button", { pressed: true })).toHaveText(
      "All categories",
    );
    await menu
      .getByRole("button", { name: "Uncategorized", exact: true })
      .click();
    await expect(menu).toBeHidden();
    await expect(filter).toHaveAccessibleName("Uncategorized");
  } finally {
    await apiDelete(request, `/templates/${template.id}`);
    await apiDelete(request, `/clauses/${clause.id}`);
  }
});
