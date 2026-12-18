import { CORE_WORKFLOW } from "../core/workflows";
import { createdTaskId, expectOnlyTask } from "../helpers/task-creation";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

test(
  "double-clicking New task creates one upcoming task",
  { tag: CORE_WORKFLOW.overviewTask },
  async ({ page, request }, testInfo) => {
    const workspace = await createTestWorkspace(
      request,
      "overview-task-create",
    );
    const release = Promise.withResolvers<undefined>();
    let creates = 0;
    await page.route(`**/tasks/${workspace.id}`, async (route) => {
      if (route.request().method() !== "PUT") {
        await route.continue();
        return;
      }
      creates += 1;
      await release.promise;
      await route.continue();
    });

    try {
      await page.goto(`/workspaces/${workspace.id}`, { waitUntil: "commit" });
      const upcoming = page.locator("section").filter({
        has: page.getByRole("heading", {
          name: "Upcoming agenda",
          exact: true,
        }),
      });
      const add = upcoming.getByRole("button", {
        name: "New task",
        exact: true,
      });
      await expect(add).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await add.dblclick();
      await expect.poll(() => creates).toBeGreaterThan(0);
      expect(creates).toBe(1);
      await expect(add).toBeDisabled();
      const entityId = await createdTaskId(page, workspace.id, () =>
        release.resolve(undefined),
      );
      await expect(
        page.getByText("Task created", { exact: true }),
      ).toBeVisible();
      const task = upcoming.getByRole("button", { name: "Untitled task" });
      await expect(task).toHaveCount(1);
      await page.reload({ waitUntil: "commit" });
      await expect(task).toHaveCount(1, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      expect(creates).toBe(1);
      await expectOnlyTask(request, {
        workspaceId: workspace.id,
        entityId,
        name: "",
      });
    } finally {
      release.resolve(undefined);
      await page.unrouteAll({ behavior: "wait" });
      await deleteTestWorkspace(request, workspace.id, {
        leave: { page, testInfo },
      });
    }
  },
);
