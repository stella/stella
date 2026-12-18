import type { Page } from "@playwright/test";
import * as v from "valibot";

import { safeIdSchema } from "@stll/api-contract/safe-id";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiStatus } from "../helpers/api";
import { createProfileTestSession } from "../helpers/profile-session";
import type { ApiOk } from "../helpers/route-mock";
import { apiJson, respond } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
} from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const openSearch = async (page: Page, route = "/workspaces") => {
  await page.goto(route, { waitUntil: "commit" });
  await expect(page.locator('[data-slot="sidebar"]')).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });

  const modifier = await page.evaluate(() =>
    navigator.platform.includes("Mac") ? "Meta" : "Control",
  );
  await page.keyboard.press(`${modifier}+k`);

  const input = page.getByRole("combobox").first();
  await expect(input).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  return input;
};

const assertActionsAboveFold = async (page: Page) => {
  const actionRows = page.locator("[data-command-action-id]");
  await expect(actionRows.first()).toBeVisible();

  const bounds = await Promise.all([
    page.getByRole("listbox").evaluate((list) => {
      const { bottom, top } = list.getBoundingClientRect();
      return {
        bottom,
        top,
        scrollHeight: list.scrollHeight,
        clientHeight: list.clientHeight,
      };
    }),
    actionRows.evaluateAll((rows) =>
      rows.map((row) => {
        const { bottom, top } = row.getBoundingClientRect();
        return { bottom, top };
      }),
    ),
  ]);
  const listBounds = bounds[0];
  const rowBounds = bounds[1];
  expect(rowBounds.length).toBeGreaterThan(0);
  expect(listBounds.scrollHeight).toBe(listBounds.clientHeight);
  const lastAction = rowBounds.at(-1);
  expect(lastAction?.bottom).toBeGreaterThan(listBounds.bottom - 32);
  expect(
    rowBounds.every(
      ({ bottom, top }) => top >= listBounds.top && bottom <= listBounds.bottom,
    ),
  ).toBe(true);
};

for (const locale of ["en", "ar"] as const) {
  test.describe(`search actions (${locale})`, () => {
    test.use({ locale });
    let profileSession:
      Awaited<ReturnType<typeof createProfileTestSession>> | undefined;
    test.beforeEach(async ({ page, baseURL }) => {
      profileSession = await createProfileTestSession({
        page,
        label: "search-actions",
        webUrl: baseURL ?? "http://localhost:3000",
        locale,
      });
    });
    test.afterEach(async () => {
      await profileSession?.cleanup();
      profileSession = undefined;
    });

    test("empty search exposes actions without scrolling", async ({ page }) => {
      const input = await openSearch(page);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        locale === "ar" ? "rtl" : "ltr",
      );
      await assertActionsAboveFold(page);
      await expect(input).toHaveValue("");
    });
  });
}

for (const locale of ["en", "ar"] as const) {
  test.describe(`localized action keyboard selection (${locale})`, () => {
    test.use({ locale });
    let profileSession:
      Awaited<ReturnType<typeof createProfileTestSession>> | undefined;
    test.beforeEach(async ({ page, baseURL }) => {
      profileSession = await createProfileTestSession({
        page,
        label: "search-actions",
        webUrl: baseURL ?? "http://localhost:3000",
        locale,
      });
    });
    test.afterEach(async () => {
      await profileSession?.cleanup();
      profileSession = undefined;
    });

    test("remains keyboard selectable after clearing a query", async ({
      page,
    }) => {
      const input = await openSearch(page);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        locale === "ar" ? "rtl" : "ltr",
      );
      const newMatterRow = page.locator(
        '[data-search-empty-row][data-command-action-id="new-matter"]',
      );
      await expect(newMatterRow).toBeVisible();
      const title =
        (await newMatterRow.locator("span").first().textContent())?.trim() ??
        "";
      expect(title).not.toBe("");

      await input.fill(title);
      await expect(newMatterRow).toHaveCount(0);
      await input.clear();
      await expect(newMatterRow).toBeVisible();
      await newMatterRow.focus();
      await expect(newMatterRow).toBeFocused();
      await newMatterRow.press("Enter");

      await expect(
        page.getByRole("heading", { name: title, exact: true }),
      ).toBeVisible();
    });
  });
}

test("new-chat action returns after clearing a query and opens an inspector chat", async ({
  page,
}) => {
  const input = await openSearch(page, "/chat");
  const actionRow = page.locator(
    '[data-search-empty-row][data-command-action-id="new-chat"]',
  );
  await expect(actionRow).toBeVisible();
  const title =
    (await actionRow.locator("span").first().textContent())?.trim() ?? "";
  expect(title).not.toBe("");

  await input.fill(title);
  await expect(actionRow).toHaveCount(0);
  await input.clear();
  await expect(actionRow).toBeVisible();
  await actionRow.click();

  await expect(
    page.locator('[data-slot="inspector-chat-panel"]'),
  ).toBeVisible();
});

test.describe("global create actions", () => {
  let workspace: TestWorkspace | null = null;

  test.beforeEach(async ({ request }) => {
    workspace = await createTestWorkspace(request, "search-actions");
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

  test("upload-document opens with a matter selector outside a matter", async ({
    page,
    request,
  }) => {
    const testWorkspace = workspace;
    if (testWorkspace === null) {
      throw new Error("Test workspace was not created");
    }
    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);
    await expect
      .poll(
        async () =>
          await apiStatus(page.request, `/workspaces/${testWorkspace.id}`),
        { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS },
      )
      .toBe(200);

    const input = await openSearch(page);
    const action = page.locator(
      '[data-search-empty-row][data-command-action-id="upload-document"]',
    );
    await expect(action).toBeVisible();
    await expect(input).toHaveValue("");
    await action.click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const matterPicker = dialog.getByRole("combobox");
    await expect(matterPicker).toBeVisible();
    await matterPicker.click();
    const matterOption = page.getByRole("option", {
      name: testWorkspace.name,
    });
    await expect(matterOption).toBeVisible();
    await matterOption.click();
    await expect(
      dialog.getByText("Upload files", { exact: true }),
    ).toBeVisible();
  });

  test("new-task is absent outside a matter", async ({ page }) => {
    const input = await openSearch(page);
    await expect(
      page.locator(
        '[data-search-empty-row][data-command-action-id="new-task"]',
      ),
    ).toHaveCount(0);
    await expect(input).toHaveValue("");
  });

  test(
    "matter actions create a task and keep upload scoped to the current matter",
    { tag: CORE_WORKFLOW.searchTask },
    async ({ page, request }) => {
      const testWorkspace = workspace;
      if (testWorkspace === null) {
        throw new Error("Test workspace was not created");
      }
      const { cookies } = await request.storageState();
      await page.context().addCookies(cookies);
      await page.goto(
        `/workspaces/${testWorkspace.id}/${testWorkspace.viewId}`,
        {
          waitUntil: "domcontentloaded",
        },
      );
      await expect(page.locator('[data-slot="sidebar"]')).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });

      const input = await openSearch(page, `/workspaces/${testWorkspace.id}`);
      const taskAction = page.locator(
        '[data-search-empty-row][data-command-action-id="new-task"]',
      );
      await expect(taskAction).toBeVisible();
      await expect(input).toHaveValue("");
      const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
      const [created] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            new URL(response.url()).pathname.replace(/\/$/u, "") ===
              `/v1/tasks/${testWorkspace.id}`,
          ready,
        ),
        taskAction.click(),
      ]);
      expect(created.ok()).toBe(true);
      const { entityId } = v.parse(
        v.object({ entityId: safeIdSchema }),
        await created.json(),
      );
      const name = `Review ${testWorkspace.name}`;
      const pane = page.locator('[data-slot="inspector-dock-pane"]');
      const taskName = pane.getByPlaceholder("Untitled task");
      await expect(taskName).toBeVisible(ready);
      await taskName.fill(name);
      const updated = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            `/v1/tasks/${testWorkspace.id}`,
        ready,
      );
      await taskName.press("Enter");
      const title = pane.locator('[data-slot="inspector-title"]');
      await expect(title).toHaveText(name, ready);
      const close = pane.getByRole("button", { name: "Close", exact: true });
      await close.click();
      await expect(title).toBeHidden(ready);
      expect((await updated).ok()).toBe(true);
      await expect
        .poll(async () => {
          const saved = await apiGet<
            ApiOk<"v1/tasks/:workspaceId/:taskId", "get">
          >(request, `/tasks/${testWorkspace.id}/${entityId}`);
          return saved.name;
        }, ready)
        .toBe(name);

      await page.reload({ waitUntil: "commit" });
      const upcoming = page.locator("section").filter({
        has: page.getByRole("heading", {
          name: "Upcoming agenda",
          exact: true,
        }),
      });
      // The row's accessible name can also include the assignee.
      await upcoming
        .getByRole("button")
        .filter({ has: page.getByText(name, { exact: true }) })
        .click(ready);
      await expect(title).toHaveText(name, ready);
      await close.click();
      await expect(title).toBeHidden(ready);

      const uploadInput = await openSearch(
        page,
        `/workspaces/${testWorkspace.id}`,
      );
      const uploadAction = page.locator(
        '[data-search-empty-row][data-command-action-id="upload-document"]',
      );
      await expect(uploadAction).toBeVisible();
      await expect(uploadInput).toHaveValue("");
      await uploadAction.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("combobox")).toHaveCount(0);
      await expect(dialog.getByText(testWorkspace.name)).toBeVisible();
    },
  );
  test("fixed matter upload recovers when its name is missing from navigation", async ({
    page,
    request,
  }) => {
    const testWorkspace = workspace;
    if (testWorkspace === null) {
      throw new Error("Test workspace was not created");
    }
    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);
    const navigationRoute = "**/v1/workspaces/navigation**";
    await page.route(navigationRoute, async (route) => {
      const response = await route.fetch();
      const body: ApiOk<"v1/workspaces/navigation", "get"> =
        await response.json();
      await respond(
        route,
        apiJson("v1/workspaces/navigation", "get", { ...body, workspaces: [] }),
        { response },
      );
    });
    await openSearch(page, `/workspaces/${testWorkspace.id}`);
    await page
      .locator(
        '[data-search-empty-row][data-command-action-id="upload-document"]',
      )
      .click();
    const dialog = page.getByRole("dialog", { name: "Upload document" });
    const retry = dialog.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Upload files", exact: true }),
    ).toHaveCount(0);
    await page.unroute(navigationRoute);
    await retry.click();
    await expect(dialog.getByText(testWorkspace.name)).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Upload files", exact: true }),
    ).toBeEnabled();
  });
});
