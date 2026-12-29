import { expect } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";

import { apiGet, apiStatus } from "../helpers/api";
import { openMatterInfo } from "../helpers/matter-page";
import type { ApiOk } from "../helpers/route-mock";
import type { BrowserErrorCollector } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";
import type { DriveScriptContext } from "./drive-context";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const assigned = "Assigned only";
const admins = "Admins and assigned";
const wholeTeam = "Whole team";

const readVisibility = async (
  api: APIRequestContext,
  matter: TestWorkspace,
) => {
  const saved = await apiGet<ApiOk<"v1/workspaces/:workspaceId", "get">>(
    api,
    `/workspaces/${matter.id}`,
  );
  expect(saved.id).toBe(matter.id);
  expect(saved.name).toBe(matter.name);
  return saved.visibility;
};

const openVisibility = async (page: Page) => {
  await openMatterInfo(page, ready);
  const control = page.getByRole("combobox", { name: "Who can see it" });
  await expect(control).toBeEnabled(ready);
  return control;
};

type VisibilityOptions = Pick<DriveScriptContext, "page"> &
  Partial<Pick<DriveScriptContext, "snap">> & {
    browserErrors?: BrowserErrorCollector;
    member?: { api: APIRequestContext; assignedMatter: TestWorkspace };
  };

const runMatterVisibility = async ({
  page,
  snap,
  browserErrors,
  member,
}: VisibilityOptions) => {
  const matter = await createTestWorkspace(page.request, "Visibility");
  try {
    const path = `/workspaces/${matter.id}`;
    const route = `${path}/${matter.viewId}`;
    const readAsOwner = async () => await readVisibility(page.request, matter);
    const checkMember = async (access: "denied" | "granted") => {
      if (!member) {
        return;
      }
      if (access === "granted") {
        expect(await readVisibility(member.api, matter)).toBe(
          MATTER_VISIBILITY.allMembers,
        );
      } else {
        expect(await apiStatus(member.api, path)).toBe(404);
      }
      expect(await readVisibility(member.api, member.assignedMatter)).toBe(
        MATTER_VISIBILITY.assignedOnly,
      );
    };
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
      expect(await readAsOwner()).toBe(MATTER_VISIBILITY.assignedOnly);
    };
    await proposeWidening();
    await snap?.("confirm-widening");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(control).toHaveText(assigned);
    expect(await readAsOwner()).toBe(MATTER_VISIBILITY.assignedOnly);
    await checkMember("denied");
    await snap?.("cancelled");

    await proposeWidening();
    await dialog.getByRole("button", { name: "Change visibility" }).click();
    await expect(dialog).toBeHidden(ready);
    await expect(control).toHaveText(admins, ready);
    expect(await readAsOwner()).toBe(MATTER_VISIBILITY.adminsAndAssigned);
    await snap?.("admins-and-assigned");

    if (member) {
      await control.click();
      await page.getByRole("option").filter({ hasText: wholeTeam }).click();
      await expect(dialog).toContainText(
        "Every team member except external users will be able to open",
      );
      await checkMember("denied");
      await dialog.getByRole("button", { name: "Change visibility" }).click();
      await expect(dialog).toBeHidden(ready);
      await expect(control).toHaveText(wholeTeam, ready);
      await checkMember("granted");
    }

    const observer = await page.context().newPage();
    const untrack = browserErrors?.trackPage(observer);
    try {
      await observer.goto(route, { waitUntil: "commit" });
      const other = await openVisibility(observer);
      await expect(other).toHaveText(member ? wholeTeam : admins, ready);
      await other.click();
      await observer.getByRole("option").filter({ hasText: assigned }).click();
      await expect(other).toHaveText(assigned, ready);
      await expect(other).toBeEnabled(ready);
      await expect(observer.getByRole("alertdialog")).toBeHidden();
      await expect
        .poll(readAsOwner, ready)
        .toBe(MATTER_VISIBILITY.assignedOnly);
    } finally {
      untrack?.();
      await observer.close();
    }
    await page.reload({ waitUntil: "commit" });
    await expect(await openVisibility(page)).toHaveText(assigned, ready);
    await checkMember("denied");
    await snap?.("restored-after-reload");
    await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
  } finally {
    await deleteTestWorkspace(page.request, matter.id);
  }
};

export default runMatterVisibility;
