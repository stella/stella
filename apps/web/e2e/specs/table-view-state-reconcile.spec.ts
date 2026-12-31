import type { Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { apiDelete, apiPut, apiStatus } from "../helpers/api";
import {
  expectSavedView,
  openSavedView,
  savedViewNames,
} from "../helpers/saved-views";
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

// The table store keeps one entry per signed-in user, keyed
// `stella:table:u:<userId>`; nothing is written under the bare name.
const readContentModes = async (page: Page) => {
  const { owned, unowned } = await page.evaluate(() => {
    const keys = Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index),
    ).filter((key): key is string => key !== null);
    return {
      owned: keys
        .filter((key) => key.startsWith("stella:table:u:"))
        .map((key) => localStorage.getItem(key)),
      unowned: localStorage.getItem("stella:table"),
    };
  });
  expect(unowned).toBeNull();
  expect(owned.length).toBeLessThanOrEqual(1);
  const raw = owned.at(0) ?? null;
  return raw === null
    ? null
    : (
        JSON.parse(raw) as {
          state: { contentMode: Record<string, Record<string, string>> };
        }
      ).state.contentMode;
};

const namedView = (label: string) => {
  const id = randomUUID();
  return { id, name: `${label} ${id.slice(0, 8)}` };
};

test.describe("per-view table state", () => {
  let workspace: TestWorkspace | null = null;

  test.beforeEach(async ({ request }) => {
    workspace = await createTestWorkspace(request, "table-view-state");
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

  test("a view deleted behind the browser's back loses its saved state on reload", async ({
    page,
    request,
  }) => {
    test.slow();

    const testWorkspace = workspace;
    if (testWorkspace === null) {
      throw new Error("Test workspace was not created");
    }

    // Both views are created here rather than reusing the matter's own: the
    // first auto-created view is the overview, which has no table toolbar.
    const firstView = namedView("First");
    const secondView = namedView("Second");
    for (const { id, name } of [firstView, secondView]) {
      await apiPut(request, `/views/${testWorkspace.id}`, {
        id,
        name,
        layout: {
          type: "table",
          version: 1,
          columnOrder: [],
          columnPinning: [testWorkspace.filePropertyId],
          filters: [],
          sorts: [],
          hiddenProperties: [],
        },
      });
    }

    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);
    await expect
      .poll(
        async () =>
          await apiStatus(page.request, `/workspaces/${testWorkspace.id}`),
        {
          message: "browser context can read the created workspace",
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
        },
      )
      .toBe(200);

    const viewUrl = `/workspaces/${testWorkspace.id}/${firstView.id}`;
    await page.goto(viewUrl, { waitUntil: "domcontentloaded" });

    await expectSavedView(page, firstView.name, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expectSavedView(page, secondView.name);

    // Content mode is persisted alongside column widths and is quick to
    // set, so it stands in for a resize. Set it on both views.
    const viewMenu = page.getByRole("button", { exact: true, name: "View" });
    const wrapContent = page.getByRole("menuitemradio", {
      exact: true,
      name: "Wrap content",
    });
    const wrapThisView = async () => {
      await viewMenu.click();
      await expect(wrapContent).toHaveAttribute("aria-checked", "false");
      await wrapContent.click();
      await expect(wrapContent).toHaveAttribute("aria-checked", "true");
      await page.keyboard.press("Escape");
      await expect(wrapContent).toBeHidden();
    };
    await wrapThisView();
    await openSavedView(page, secondView.name);
    await wrapThisView();
    await expect
      .poll(async () => (await readContentModes(page))?.[testWorkspace.id], {
        message: "both views' content mode reached storage",
      })
      .toEqual({
        [firstView.id]: "fit-content",
        [secondView.id]: "fit-content",
      });

    await apiDelete(
      request,
      `/views/${testWorkspace.id}/view/${secondView.id}`,
    );

    await page.goto(viewUrl, { waitUntil: "domcontentloaded" });
    // Gone from the strip altogether: neither a tab nor in the menu.
    await expectSavedView(page, firstView.name, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    expect(await savedViewNames(page)).not.toContain(secondView.name);
    await expect
      .poll(async () => (await readContentModes(page))?.[testWorkspace.id], {
        message: "the deleted view's state is gone and the other's kept",
      })
      .toEqual({ [firstView.id]: "fit-content" });
  });
});
