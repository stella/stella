import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiWrite } from "../helpers/api";
import type { ApiOk } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

test(
  "closing the task inspector commits the focused name field",
  { tag: CORE_WORKFLOW.taskName },
  async ({ page, request }, testInfo) => {
    const workspace = await createTestWorkspace(request, "task-name-on-close");
    try {
      const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
      const original = "Review the agreement";
      const edited = "Review the agreement before signing";
      const task = await apiWrite(request, {
        method: "put",
        path: "v1/tasks/:workspaceId",
        params: { workspaceId: workspace.id },
        body: { name: original },
      });
      await page.goto(`/workspaces/${workspace.id}`, { waitUntil: "commit" });
      const upcoming = page.locator("section").filter({
        has: page.getByRole("heading", {
          name: "Upcoming agenda",
          exact: true,
        }),
      });
      const pane = page.locator('[data-slot="inspector-dock-pane"]');
      const title = pane.locator('[data-slot="inspector-title"]');
      await upcoming
        .getByRole("button", { name: original, exact: true })
        .click(ready);
      await title.getByRole("button", { name: original }).click(ready);
      const input = pane.locator('[data-slot="inline-rename-input"]');
      await expect(input).toHaveValue(original);
      await input.fill(edited);
      await expect(input).toBeFocused();
      // Closing while typing must commit without a separate Enter or Tab.
      const updated = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            `/v1/tasks/${workspace.id}`,
        ready,
      );
      await pane.getByRole("button", { name: "Close", exact: true }).click();
      await expect(input).toBeHidden();
      await expect(title).toBeHidden();
      expect((await updated).ok()).toBe(true);
      await expect
        .poll(async () => {
          const saved = await apiGet<
            ApiOk<"v1/tasks/:workspaceId/:taskId", "get">
          >(request, `/tasks/${workspace.id}/${task.entityId}`);
          return saved.name;
        }, ready)
        .toBe(edited);

      await page.reload({ waitUntil: "commit" });
      await upcoming
        .getByRole("button", { name: edited, exact: true })
        .click(ready);
      await expect(title).toHaveText(edited, ready);
    } finally {
      await deleteTestWorkspace(request, workspace.id, {
        leave: { page, testInfo },
      });
    }
  },
);
