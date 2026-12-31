import type { Page } from "@playwright/test";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPut } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { nameSignedInUser } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const COLLEAGUE = "Radim Vrbenský";
const TASK_NAME = "Check the liability cap";

test(
  "a comment that names a colleague reaches them, and its author's edit, delete and mute survive a reload",
  { tag: CORE_WORKFLOW.taskComments },
  async ({ browser, browserErrors, colleague: member, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await nameSignedInUser(member.api, COLLEAGUE);
    const matter = await createTestWorkspace(request, "task-comments", {
      memberUserIds: [member.userId],
    });
    const task = await apiPut<ApiOk<"v1/tasks/:workspaceId", "put">>(
      request,
      `/tasks/${matter.id}`,
      { name: TASK_NAME },
    );
    const stored = async (api = request) => {
      const { items } = await apiGet<
        ApiOk<"v1/tasks/:workspaceId/:taskId/comments", "get">
      >(api, `/tasks/${matter.id}/${task.entityId}/comments`);
      return items.map(({ body, mentions }) => ({
        body,
        named: mentions.map((mention) => mention.userId),
      }));
    };
    const openTask = async (from: Page) => {
      await from.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
      await from
        .getByRole("button", { name: TASK_NAME, exact: true })
        .first()
        .click(ready);
      const pane = from.locator('[data-slot="inspector-dock-pane"]');
      const box = pane.getByRole("textbox", { name: "Add a comment" });
      await expect(box).toBeVisible(ready);
      return { box, pane };
    };

    const { box, pane } = await openTask(page);
    await box.click();
    await box.pressSequentially("Please check this, @Rad");
    await page
      .getByRole("dialog")
      .getByRole("button", { name: COLLEAGUE })
      .click(ready);
    await page.keyboard.press("Enter");
    const named = [member.userId];
    await expect
      .poll(async () => await stored(), ready)
      .toEqual([{ body: `Please check this, @${COLLEAGUE}`, named }]);
    // The words leave the box once they are stored.
    await expect(box).toHaveText("", ready);
    // A poll can overlap the write it waits for: read again once it is done.
    expect(await stored()).toEqual([
      { body: `Please check this, @${COLLEAGUE}`, named },
    ]);

    await expect
      .poll(async () => {
        const { items } = await apiGet<ApiOk<"v1/notifications", "get">>(
          member.api,
          "/notifications",
        );
        return items.filter(({ entityId }) => entityId === task.entityId)
          .length;
      }, ready)
      .toBe(1);
    const colleague = await openBrowserOf({
      api: member.api,
      browser,
      browserErrors,
    });
    try {
      const theirs = await openTask(colleague.page);
      const row = theirs.pane.getByRole("listitem");
      await expect(row).toContainText("Please check this", ready);
      await expect(
        row.getByRole("button", { name: "Edit comment" }),
      ).toHaveCount(0);
    } finally {
      await colleague.close();
    }

    const row = pane.getByRole("listitem");
    await row.hover();
    await row.getByRole("button", { name: "Edit comment" }).click(ready);
    const edit = pane.getByRole("textbox", { name: "Edit comment" });
    await edit.press("End");
    await edit.pressSequentially(" by Friday");
    await edit.press("Enter");
    const edited = {
      body: `Please check this, @${COLLEAGUE} by Friday`,
      named,
    };
    await expect.poll(async () => await stored(), ready).toEqual([edited]);

    const reopened = await openTask(page);
    const kept = reopened.pane.getByRole("listitem");
    await expect(kept).toContainText("by Friday", ready);
    expect(await stored()).toEqual([edited]);
    await kept.hover();
    await kept.getByRole("button", { name: "Delete comment" }).click(ready);
    const confirm = page.getByRole("alertdialog");
    await confirm.getByRole("button", { name: /delete/iu }).click(ready);
    await expect.poll(async () => await stored(member.api), ready).toEqual([]);
    // The open dialog hides the page behind it from role queries.
    await expect(confirm).toBeHidden(ready);
    await expect(reopened.box).toBeVisible(ready);
    await expect(kept).toHaveCount(0, ready);
    expect(await stored(member.api)).toEqual([]);

    const muteStateFor = async (api = request) => {
      const { muteState } = await apiGet<
        ApiOk<"v1/tasks/:workspaceId/:taskId/mute-state", "get">
      >(api, `/tasks/${matter.id}/${task.entityId}/mute-state`);
      return muteState;
    };
    await reopened.pane
      .getByRole("button", { name: /^Mute this task/u })
      .click(ready);
    const muted = { name: "Muted. Unmute this task" };
    await expect(reopened.pane.getByRole("button", muted)).toBeVisible(ready);
    expect(await muteStateFor()).toBe("muted");
    // The colleague still hears of the task.
    expect(await muteStateFor(member.api)).toBe("unmuted");

    const silenced = await openTask(page);
    await expect(silenced.pane.getByRole("button", muted)).toBeVisible(ready);
    expect(await muteStateFor(), "the mute survives a reload").toBe("muted");
    await silenced.pane.getByRole("button", muted).click(ready);
    await expect(
      silenced.pane.getByRole("button", { name: /^Mute this task/u }),
    ).toBeVisible(ready);
    expect(await muteStateFor()).toBe("unmuted");
  },
);
