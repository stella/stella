import { CORE_WORKFLOW } from "../core/workflows";
import { matterAgenda } from "../helpers/matter-page";
import { createdTaskId, expectOnlyTask } from "../helpers/task-creation";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

test(
  "a task typed into the overview is created once, under its name",
  { tag: CORE_WORKFLOW.overviewTask },
  async ({ page, request }, testInfo) => {
    const workspace = await createTestWorkspace(
      request,
      "overview-task-create",
    );
    const release = Promise.withResolvers<undefined>();
    let creates = 0;
    const name = "File the response";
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
      const upcoming = matterAgenda(page);
      const add = upcoming.getByRole("button", {
        name: "Add",
        exact: true,
      });
      await expect(add).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await add.click();
      const field = upcoming.getByRole("textbox", {
        name: "New task",
        exact: true,
      });
      await expect(field).toBeFocused();
      expect(creates).toBe(0);
      await field.fill(name);
      await field.press("Enter");
      await expect.poll(() => creates).toBe(1);
      // The typed line shows before the server answers, and the next waits.
      await expect(upcoming.getByText(name, { exact: true })).toBeVisible();
      await expect(field).toBeFocused();
      await expect(field).toHaveValue("");
      await field.press("Escape");
      await expect(field).toHaveCount(0);
      const entityId = await createdTaskId(page, workspace.id, () =>
        release.resolve(undefined),
      );
      const task = upcoming.getByRole("button", { name, exact: true });
      await expect(task).toHaveCount(1);
      await page.reload({ waitUntil: "commit" });
      await expect(task).toHaveCount(1, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      expect(creates).toBe(1);
      await expectOnlyTask(request, {
        workspaceId: workspace.id,
        entityId,
        name,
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
