import { panic } from "better-result";

import { apiGet, apiPost, apiPut } from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { readEmailsTo } from "../helpers/mail-catcher";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const TASK_SUBJECT = "A task was assigned to you";
const LINK = /https?:\/\/[^\s/]+\/unsubscribe#[\w.-]+/u;

test(
  "the link in a task email turns off those emails, signed out and after a lost reply, and nothing else",
  { tag: CORE_WORKFLOW.emailUnsubscribe },
  async ({
    browser,
    browserErrors,
    colleague,
    ownOrganization,
    page,
    request,
  }) => {
    const { user } = await readOrganizationSession(request);
    const thirdApi = await ownOrganization.addMember("reviewer");
    const third = await readOrganizationSession(thirdApi);
    const matter = await createTestWorkspace(request, "email-choice", {
      memberUserIds: [colleague.userId, third.user.id],
    });
    const assign = async (name: string, userIds: readonly string[]) => {
      const { entityId } = await apiPut<ApiOk<"v1/tasks/:workspaceId", "put">>(
        colleague.api,
        `/tasks/${matter.id}`,
        { name },
      );
      for (const userId of userIds) {
        await apiPost(colleague.api, `/tasks/${matter.id}/assignees`, {
          taskId: entityId,
          userId,
        });
      }
      return entityId;
    };
    const taskEmails = async (address: string) =>
      (await readEmailsTo(request, address)).filter(
        ({ Subject }) => Subject === TASK_SUBJECT,
      );
    const preferences = async () => {
      const read = await apiGet<ApiOk<"v1/me/notification-preferences", "get">>(
        request,
        "/me/notification-preferences",
      );
      return read.preferences;
    };
    const before = await preferences();
    expect(before.task_assigned.email).toBe(true);

    await assign("Collect the site plans", [user.id]);
    await expect
      .poll(async () => (await taskEmails(user.email)).length, ready)
      .toBe(1);
    const [email] = await taskEmails(user.email);
    const [link] =
      email?.Text.match(LINK) ?? panic("The email has no unsubscribe link");

    // The email is read on a device where nobody is signed in.
    const context = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: { cookies: [], origins: [] },
    });
    const stopWatching = watchColleague(context);
    const reader = await context.newPage();
    const detachErrors = browserErrors.trackPage(reader);
    try {
      await reader.goto(link, { waitUntil: "commit" });
      const turnOff = reader.getByRole("button", {
        name: "Turn off these emails",
        exact: true,
      });
      await expect(turnOff).toBeEnabled(ready);
      expect(await preferences(), "opening the link changes nothing").toEqual(
        before,
      );

      // The API saves the choice, and its reply gets lost.
      let replyLost = false;
      await reader.route(
        ({ pathname }) => pathname.startsWith("/public/email-unsubscribe/"),
        async (route) => {
          if (replyLost || route.request().method() !== "POST") {
            await route.fallback();
            return;
          }
          replyLost = true;
          const saved = await route.fetch(ready);
          expect(saved.ok()).toBe(true);
          await route.abort("connectionreset");
        },
      );
      await turnOff.click(ready);
      await expect(
        reader.getByRole("heading", { name: /^Network error\./u }),
      ).toBeVisible(ready);
      await turnOff.click(ready);
      await expect(
        reader.getByRole("heading", { name: "Emails are off", exact: true }),
      ).toBeVisible(ready);
      await expect(
        reader.getByText(/no longer get emails for: Assigned tasks\./u),
      ).toBeVisible(ready);
    } finally {
      stopWatching();
      detachErrors();
      await context.close();
    }

    await page.goto("/settings/account/notifications", { waitUntil: "commit" });
    const channel = (name: string) =>
      page.getByRole("checkbox", { name, exact: true });
    await expect(
      channel("Assigned tasks In-app"),
      "the app itself still tells about assigned tasks",
    ).toBeChecked(ready);
    await expect(channel("Assigned tasks Email")).not.toBeChecked();
    await expect(channel("Mentions Email")).toBeChecked();
    expect(
      await preferences(),
      "only the emails about assigned tasks are off",
    ).toEqual({
      ...before,
      task_assigned: { ...before.task_assigned, email: false },
    });

    // The next task goes to both: it reaches one by email and the person who
    // turned the emails off in the app alone.
    const nextTaskId = await assign("Book the surveyor", [
      user.id,
      third.user.id,
    ]);
    await expect
      .poll(async () => (await taskEmails(third.user.email)).length, ready)
      .toBe(1);
    const { items } = await apiGet<ApiOk<"v1/notifications", "get">>(
      request,
      "/notifications",
    );
    expect(items.map(({ entityId }) => entityId)).toContain(nextTaskId);
    expect(await taskEmails(user.email)).toHaveLength(1);
  },
);
