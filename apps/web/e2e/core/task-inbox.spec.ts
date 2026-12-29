import { todayFor } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { answered } from "../helpers/answered";
import {
  API_REQUEST_TIMEOUT_MS,
  apiGet,
  apiPost,
  apiPut,
  E2E_API_ORIGIN,
} from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { readEmailsTo } from "../helpers/mail-catcher";
import { matterAgenda, matterAgendaHeading } from "../helpers/matter-page";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { nameSignedInUser } from "../helpers/sign-in";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { watchColleague } from "./evidence";

type TaskDetail = ApiOk<"v1/tasks/:workspaceId/:taskId", "get">;
type NotificationList = ApiOk<"v1/notifications", "get">;

const TASK_NAME = "Prepare witness chronology";

test(
  "an assigned task sends one notification email and completes from the colleague inbox after a concurrent reassignment",
  { tag: CORE_WORKFLOW.taskInbox },
  async ({
    browser,
    browserErrors,
    colleague: member,
    ownOrganization,
    page,
    request,
  }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const colleagueSession = await readOrganizationSession(member.api);
    const secondColleagueApi = await ownOrganization.addMember("reviewer");
    await nameSignedInUser(secondColleagueApi, "Alex Reviewer");
    const secondColleague = await readOrganizationSession(secondColleagueApi);

    const matter = await createTestWorkspace(request, "litigation-prep", {
      memberUserIds: [member.userId, secondColleague.user.id],
    });
    // Seeded by the colleague so they are the active accountable owner under
    // governed workflow while still unassigned as a collaborator.
    const createdTask = await apiPut<ApiOk<"v1/tasks/:workspaceId", "put">>(
      member.api,
      `/tasks/${matter.id}`,
      { name: TASK_NAME, dueDate: todayFor("UTC").toString() },
    );

    const readTask = async (api = request) =>
      await apiGet<TaskDetail>(
        api,
        `/tasks/${matter.id}/${createdTask.entityId}`,
      );

    // Owner assigns the task to the colleague through the matter inspector.
    await page.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
    const upcoming = matterAgenda(page);
    await upcoming
      .getByRole("button", { name: TASK_NAME, exact: true })
      .click(ready);

    const ownerPane = page.locator('[data-slot="inspector-dock-pane"]');
    await ownerPane
      .getByRole("button", { name: "Add assignee", exact: true })
      .click(ready);
    const assigneeInput = page.getByRole("combobox", { name: "Add assignee" });
    await assigneeInput.click(ready);
    await assigneeInput.fill(colleagueSession.user.name);
    const [assignedResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            `/v1/tasks/${matter.id}/assignees`,
        ready,
      ),
      page
        .getByRole("option", { name: colleagueSession.user.name })
        .first()
        .click(ready),
    ]);
    expect(assignedResponse.ok()).toBe(true);

    expect(
      (await readTask()).assignees.some(
        (assignee) => assignee.user?.id === member.userId,
      ),
    ).toBe(true);

    // Wait for the in-app notification and the single notification email.
    await expect
      .poll(
        async () => {
          const notifications = await apiGet<NotificationList>(
            member.api,
            "/notifications",
          );
          return notifications.items.some(
            (item) =>
              item.kind === "task_assigned" &&
              item.entityId === createdTask.entityId,
          );
        },
        { ...ready, message: "colleague receives task_assigned notification" },
      )
      .toBe(true);

    await expect
      .poll(
        async () =>
          (await readEmailsTo(request, colleagueSession.user.email)).map(
            ({ Subject }) => Subject,
          ),
        ready,
      )
      .toEqual([expect.stringMatching(/assign|task/iu)]);

    const colleagueContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: await member.api.storageState(),
    });
    const stopWatching = watchColleague(colleagueContext);
    const colleaguePage = await colleagueContext.newPage();
    const detachErrors = browserErrors.trackPage(colleaguePage);

    try {
      await colleaguePage.goto("/inbox", { waitUntil: "commit" });
      // The open item's tab and title carry the same name as its row.
      const row = colleaguePage
        .locator('[data-slot="inbox-rows"]')
        .getByRole("link", { name: TASK_NAME, exact: true });
      const colleaguePane = colleaguePage.locator(
        '[data-slot="inspector"]:visible',
      );
      const finish = colleaguePane.getByRole("button", {
        name: "Done",
        exact: true,
      });
      const inspectorTitle = colleaguePage.locator(
        '[data-slot="inspector-title"]:visible',
      );
      const address = `/workspaces/${matter.id}?task=${createdTask.entityId}`;
      await expect(row).toHaveAttribute("href", address, ready);
      await colleaguePage.goto(address, { waitUntil: "commit" });
      await expect(colleaguePage).toHaveURL(
        (url) =>
          url.pathname.startsWith(`/workspaces/${matter.id}/`) &&
          url.pathname.split("/")[3]?.length === 36 &&
          !url.searchParams.has("task"),
        ready,
      );
      await expect(inspectorTitle).toHaveText(TASK_NAME, ready);
      await colleaguePane
        .getByRole("button", { name: "Close", exact: true })
        .click(ready);
      await expect(inspectorTitle).toBeHidden(ready);
      await colleaguePage.goto("/inbox", { waitUntil: "commit" });
      await row.press("Enter", ready);
      await expect(colleaguePane).toBeFocused(ready);
      await expect(inspectorTitle).toHaveText(TASK_NAME, ready);
      await expect(row).toHaveAttribute("aria-expanded", "true", ready);
      await colleaguePage.keyboard.press("Escape");
      await expect(inspectorTitle).toBeHidden(ready);
      await expect(row).toBeFocused(ready);
      // The shell renders one of the two only once it has taken the new width.
      const narrow = colleaguePage.locator('[data-slot="sidebar-trigger"]');
      const wide = colleaguePage.locator('[data-slot="sidebar-container"]');
      for (const { width, height, shell } of [
        { width: 390, height: 844, shell: narrow },
        { width: 240, height: 844, shell: narrow },
        { width: 1440, height: 900, shell: wide },
      ]) {
        await colleaguePage.setViewportSize({ width, height });
        await expect(shell).toBeVisible(ready);
        await row.press("Space", ready);
        await expect(inspectorTitle).toHaveText(TASK_NAME, ready);
        await expect(finish).toBeInViewport(ready);
        await colleaguePane
          .getByRole("button", { name: "Close", exact: true })
          .click(ready);
        await expect(inspectorTitle).toBeHidden(ready);
        await expect(row).toBeVisible(ready);
      }
      await row.press("Enter", ready);
      await colleaguePane
        .getByRole("button", { name: "Pass on", exact: true })
        .click(ready);
      await expect(
        colleaguePage.getByRole("menuitem", {
          name: secondColleague.user.name,
          exact: true,
        }),
      ).toBeVisible(ready);
      await expect(
        colleaguePage.getByRole("menuitem", {
          name: colleagueSession.user.name,
          exact: true,
        }),
      ).toHaveCount(0);
      await colleaguePage.keyboard.press("Escape");
      await expect(finish).toBeVisible(ready);

      // Interruption: owner reassigns the task to a second colleague while the
      // first colleague has it open in their inbox.
      const removeResponse = await request.delete(
        `${E2E_API_ORIGIN}/v1/tasks/${matter.id}/assignees`,
        {
          data: { taskId: createdTask.entityId, userId: member.userId },
          timeout: API_REQUEST_TIMEOUT_MS,
        },
      );
      expect(removeResponse.ok()).toBe(true);
      await apiPost(request, `/tasks/${matter.id}/assignees`, {
        taskId: createdTask.entityId,
        userId: secondColleague.user.id,
      });

      // The colleague completes the task from the inbox.
      await answered(
        colleaguePage,
        { ...ready, method: "PATCH", path: `/v1/tasks/${matter.id}` },
        async () => await finish.click(ready),
      );
      await expect(inspectorTitle).toBeHidden(ready);
      await colleaguePage
        .getByRole("tab", { name: "Done", exact: true })
        .click(ready);
      await expect(
        colleaguePage.getByRole("link", { name: TASK_NAME, exact: true }),
      ).toBeVisible(ready);

      // Reload both browsers and verify completion plus preserved reassignment.
      await page.reload({ waitUntil: "commit" });
      await expect(matterAgendaHeading(page)).toBeVisible(ready);
      await expect(
        upcoming.getByRole("button", { name: TASK_NAME, exact: true }),
      ).toHaveCount(0);

      const openWork = await answered(
        colleaguePage,
        { ...ready, method: "GET", path: "/v1/inbox" },
        async () => await colleaguePage.reload({ waitUntil: "commit" }),
      );
      expect(
        await openWork.text(),
        "the inbox is read without the finished task",
      ).not.toContain(createdTask.entityId);
      await expect(colleaguePage.getByRole("tab").first()).toBeVisible(ready);
      await expect(
        colleaguePage.getByRole("main").getByText(TASK_NAME, { exact: true }),
      ).toHaveCount(0);

      const finalOwner = await readTask(request);
      const finalColleague = await readTask(member.api);
      expect(finalOwner.status).toBe("done");
      expect(finalColleague.status).toBe("done");
      expect(finalOwner.assignees.map((assignee) => assignee.user?.id)).toEqual(
        [secondColleague.user.id],
      );

      // The first colleague still received exactly one notification email.
      expect(
        await readEmailsTo(request, colleagueSession.user.email),
      ).toHaveLength(1);
    } finally {
      stopWatching();
      detachErrors();
      await colleagueContext.close();
    }
  },
);
