import type { APIRequestContext } from "@playwright/test";
import * as v from "valibot";

import { CORE_WORKFLOW } from "../core/workflows";
import {
  API_REQUEST_TIMEOUT_MS,
  apiGet,
  apiPost,
  apiPut,
  E2E_API_ORIGIN,
} from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { watchColleague } from "./evidence";

type TaskDetail = ApiOk<"v1/tasks/:workspaceId/:taskId", "get">;
type NotificationList = ApiOk<"v1/notifications", "get">;

const TASK_NAME = "Prepare witness chronology";
const MAIL_CATCHER_ORIGIN =
  process.env["E2E_MAIL_CATCHER_URL"] ?? "http://127.0.0.1:8025";

const mailpitMessagesSchema = v.object({
  messages: v.array(
    v.object({
      ID: v.string(),
      Subject: v.string(),
      To: v.array(v.object({ Address: v.string() })),
    }),
  ),
});

const readMailpitMessagesFor = async (
  request: APIRequestContext,
  recipientEmail: string,
) => {
  const response = await request.get(`${MAIL_CATCHER_ORIGIN}/api/v1/messages`, {
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  expect(response.ok()).toBe(true);
  const parsed = v.parse(mailpitMessagesSchema, await response.json());
  const normalized = recipientEmail.toLowerCase();
  return parsed.messages.filter((message) =>
    message.To.some(
      (recipient) => recipient.Address.toLowerCase() === normalized,
    ),
  );
};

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
    const secondColleague = await readOrganizationSession(secondColleagueApi);

    const matter = await createTestWorkspace(request, "litigation-prep", {
      memberUserIds: [member.userId, secondColleague.user.id],
    });
    // Seeded by the colleague so they are the active accountable owner under
    // governed workflow while still unassigned as a collaborator.
    const createdTask = await apiPut<ApiOk<"v1/tasks/:workspaceId", "put">>(
      member.api,
      `/tasks/${matter.id}`,
      { name: TASK_NAME },
    );

    const readTask = async (api = request) =>
      await apiGet<TaskDetail>(
        api,
        `/tasks/${matter.id}/${createdTask.entityId}`,
      );

    // Owner assigns the task to the colleague through the matter inspector.
    await page.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
    const upcoming = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Upcoming agenda", exact: true }),
    });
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
    await page
      .getByRole("option", { name: colleagueSession.user.name })
      .first()
      .click(ready);

    await expect
      .poll(
        async () =>
          (await readTask()).assignees.some(
            (assignee) => assignee.user?.id === member.userId,
          ),
        ready,
      )
      .toBe(true);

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
      .poll(async () => {
        const messages = await readMailpitMessagesFor(
          request,
          colleagueSession.user.email,
        );
        return messages.filter((message) =>
          /assign|task/iu.test(message.Subject),
        ).length;
      }, ready)
      .toBe(1);

    const colleagueContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: await member.api.storageState(),
    });
    const stopWatching = watchColleague(colleagueContext);
    const colleaguePage = await colleagueContext.newPage();
    const detachErrors = browserErrors.trackPage(colleaguePage);

    try {
      await colleaguePage.goto("/inbox", { waitUntil: "commit" });
      await colleaguePage
        .getByText(TASK_NAME, { exact: true })
        .first()
        .click(ready);

      const colleaguePane = colleaguePage.locator(
        '[data-slot="inspector-dock-pane"]',
      );
      const statusTrigger = colleaguePane
        .getByRole("combobox")
        .filter({ hasText: "Open" })
        .first();
      await expect(statusTrigger).toBeVisible(ready);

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
      await statusTrigger.click(ready);
      await colleaguePage
        .getByRole("option", { name: "Done", exact: true })
        .click(ready);
      await expect(
        colleaguePane.getByRole("combobox").filter({ hasText: "Done" }).first(),
      ).toBeVisible(ready);

      // Reload both browsers and verify completion plus preserved reassignment.
      await page.reload({ waitUntil: "commit" });
      await expect(
        page.getByRole("heading", { name: "Upcoming agenda", exact: true }),
      ).toBeVisible(ready);
      await expect(
        upcoming.getByRole("button", { name: TASK_NAME, exact: true }),
      ).toHaveCount(0);

      await colleaguePage.reload({ waitUntil: "commit" });
      await expect(colleaguePage.getByRole("tab").first()).toBeVisible(ready);
      await expect(
        colleaguePage.getByText(TASK_NAME, { exact: true }),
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
        await readMailpitMessagesFor(request, colleagueSession.user.email),
      ).toHaveLength(1);
    } finally {
      stopWatching();
      detachErrors();
      await colleagueContext.close();
    }
  },
);
