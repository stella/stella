import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";

import { apiGet } from "../helpers/api";
import type { BrowserErrorCollector } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import type { DriveScriptContext } from "./drive-context";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const assigned = "Assigned only";
const admins = "Admins and assigned";

const openVisibility = async (page: Page) => {
  await page.getByRole("button", { name: "Matter info" }).click(ready);
  const control = page.getByRole("combobox", { name: "Who can see it" });
  await expect(control).toBeEnabled(ready);
  return control;
};

type VisibilityOptions = Pick<DriveScriptContext, "page"> &
  Partial<Pick<DriveScriptContext, "snap">> & {
    browserErrors?: BrowserErrorCollector;
  };

const runMatterVisibility = async ({
  page,
  snap,
  browserErrors,
}: VisibilityOptions) => {
  const matter = await createTestWorkspace(page.request, "Visibility");
  try {
    const path = `/workspaces/${matter.id}`;
    const route = `${path}/${matter.viewId}`;
    const readMatter = async () => await apiGet(page.request, path);
    await page.goto(route, { waitUntil: "commit" });
    const control = await openVisibility(page);
    await expect(control).toHaveText(assigned, ready);
    const dialog = page.getByRole("alertdialog");
    const proposeWidening = async () => {
      await control.click();
      await page.getByRole("option").filter({ hasText: admins }).click();
      await expect(dialog).toContainText(
        "Owners and admins will be able to open",
      );
      expect(await readMatter()).toMatchObject({
        visibility: MATTER_VISIBILITY.assignedOnly,
      });
    };
    await proposeWidening();
    await snap?.("confirm-widening");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(control).toHaveText(assigned);
    expect(await readMatter()).toMatchObject({
      visibility: MATTER_VISIBILITY.assignedOnly,
    });
    await snap?.("cancelled");

    await proposeWidening();
    await dialog.getByRole("button", { name: "Change visibility" }).click();
    await expect(dialog).toBeHidden(ready);
    await expect(control).toHaveText(admins, ready);
    expect(await readMatter()).toMatchObject({
      visibility: MATTER_VISIBILITY.adminsAndAssigned,
    });
    await snap?.("admins-and-assigned");

    const observer = await page.context().newPage();
    const untrack = browserErrors?.trackPage(observer);
    try {
      await observer.goto(route, { waitUntil: "commit" });
      const other = await openVisibility(observer);
      await expect(other).toHaveText(admins, ready);
      await other.click();
      await observer.getByRole("option").filter({ hasText: assigned }).click();
      await expect(other).toHaveText(assigned, ready);
      await expect(other).toBeEnabled(ready);
      await expect(observer.getByRole("alertdialog")).toBeHidden();
      await expect.poll(readMatter, ready).toMatchObject({
        visibility: MATTER_VISIBILITY.assignedOnly,
      });
    } finally {
      untrack?.();
      await observer.close();
    }
    await page.reload({ waitUntil: "commit" });
    await expect(await openVisibility(page)).toHaveText(assigned, ready);
    await snap?.("restored-after-reload");
    await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
  } finally {
    await deleteTestWorkspace(page.request, matter.id);
  }
};

export default runMatterVisibility;
