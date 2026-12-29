import { apiGet, apiPost, apiPut } from "../helpers/api";
import { readEmailsTo } from "../helpers/mail-catcher";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import { apiAnswer } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const FIRST_TASK = "Order the land register extract";
const SECOND_TASK = "Call the surveyor";
const OPENED_TASK = "Draft the boundary agreement";
const READ_AT_ONCE_TASK = "Return the borrowed keys";
const EMAIL_ONLY_TASK = "Archive the site photographs";
const LAST_TASK = "Send the signed agreement";

test(
  "assigned tasks are announced, read one by one or together, and kept out of the app when the person turns that off",
  { tag: CORE_WORKFLOW.notifications },
  async ({ colleague, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const owner = await readOrganizationSession(request);
    const matter = await createTestWorkspace(request, "notifications", {
      memberUserIds: [colleague.userId],
    });
    /** The colleague creates a task and assigns it to the owner. */
    const assign = async (name: string) => {
      const { entityId } = await apiPut<ApiOk<"v1/tasks/:workspaceId", "put">>(
        colleague.api,
        `/tasks/${matter.id}`,
        { name },
      );
      await apiPost(colleague.api, `/tasks/${matter.id}/assignees`, {
        taskId: entityId,
        userId: owner.user.id,
      });
      return entityId;
    };
    const readInbox = async () =>
      await apiGet<ApiOk<"v1/notifications", "get">>(request, "/notifications");
    const waitForInbox = async (count: number) =>
      await expect
        .poll(async () => (await readInbox()).items.length, {
          ...ready,
          message: `${count} notifications are filed`,
        })
        .toBe(count);
    /** Which of these tasks an email told the owner of, once per email. */
    const announcedByEmail = async (tasks: readonly string[]) =>
      (await readEmailsTo(request, owner.user.email))
        .filter(({ Subject }) => Subject === "A task was assigned to you")
        .flatMap(({ Text }) => tasks.filter((name) => Text.includes(name)))
        .toSorted();
    const bell = (name: string) =>
      page.getByRole("button", { name, exact: true });
    const panel = page.getByRole("dialog", {
      name: "Notifications",
      exact: true,
    });
    const rows = panel.getByRole("link", { name: /assigned you a task/u });
    /** Does something on the page and waits until its write was accepted. */
    const saved = async (
      { method, path }: { method: string; path: RegExp },
      act: () => Promise<void>,
    ) => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (answer) =>
            answer.request().method() === method &&
            path.test(new URL(answer.url()).pathname.replace(/\/$/u, "")),
          ready,
        ),
        act(),
      ]);
      expect(response.ok(), `${method} ${path.source}`).toBe(true);
    };

    // 1. Three assignments wait at the bell; opening one reads only that one.
    await assign(FIRST_TASK);
    await assign(SECOND_TASK);
    await waitForInbox(2);
    const openedTaskId = await assign(OPENED_TASK);
    await waitForInbox(3);
    // The colleague who assigned them cannot mark the owner's as read.
    for (const { id } of (await readInbox()).items) {
      expectRefused({
        call: "a colleague's reading of the owner's notification",
        answer: await apiAnswer(colleague.api, {
          method: "PATCH",
          path: `/notifications/${id}/read`,
        }),
        status: 404,
      });
    }
    expect((await readInbox()).unreadCount).toBe(3);
    const unreadTasks = [FIRST_TASK, SECOND_TASK, OPENED_TASK].toSorted();
    await expect
      .poll(async () => await announcedByEmail(unreadTasks), {
        ...ready,
        message: "each task still unread is announced by one email",
      })
      .toEqual(unreadTasks);

    await page.goto("/workspaces", { waitUntil: "commit" });
    await bell("3 unread notifications").click(ready);
    await expect(rows).toHaveCount(3, ready);
    await expect(rows.first()).toHaveAttribute(
      "href",
      `/workspaces/${matter.id}?task=${openedTaskId}`,
      ready,
    );
    await saved(
      { method: "PATCH", path: /^\/v1\/notifications\/[^/]+\/read$/u },
      async () => await rows.first().click(ready),
    );
    await expect(
      page
        .locator('[data-slot="inspector-dock-pane"]')
        .locator('[data-slot="inspector-title"]')
        .getByRole("button", { name: OPENED_TASK }),
    ).toBeVisible(ready);
    // The owner comes back later: the other two still wait.
    await page.goto("/workspaces", { waitUntil: "commit" });
    await expect(
      bell("2 unread notifications"),
      "the opened notification is read and the others are not",
    ).toBeVisible(ready);
    expect(
      (await readInbox()).items
        .filter(({ readAt }) => readAt !== null)
        .map(({ entityId }) => entityId),
    ).toEqual([openedTaskId]);

    await bell("2 unread notifications").click(ready);
    await panel.getByRole("tab", { name: /^Unread/u }).click(ready);
    await expect(rows).toHaveCount(2, ready);
    await saved(
      { method: "POST", path: /^\/v1\/notifications\/read-all$/u },
      async () =>
        await panel
          .getByRole("button", { name: "Mark all as read", exact: true })
          .click(ready),
    );
    await expect(
      panel.getByText("No unread notifications", { exact: true }),
    ).toBeVisible(ready);
    expect((await readInbox()).unreadCount).toBe(0);

    // 2. A notification read at once needs no email.
    const readTaskId = await assign(READ_AT_ONCE_TASK);
    await waitForInbox(4);
    const newest = (await readInbox()).items.at(0);
    expect(newest?.entityId).toBe(readTaskId);
    const read = await apiAnswer(request, {
      method: "PATCH",
      path: `/notifications/${newest?.id ?? ""}/read`,
    });
    expect(read.status, read.body).toBe(200);

    // 3. Assigned tasks no longer show in the app; the email still goes out.
    const openSettings = async () => {
      await page.goto("/settings/account/notifications", {
        waitUntil: "commit",
      });
    };
    const inApp = page.getByRole("checkbox", {
      name: "Assigned tasks In-app",
      exact: true,
    });
    const switchInApp = async () =>
      await saved(
        { method: "PATCH", path: /^\/v1\/me\/notification-preferences$/u },
        async () => await inApp.click(ready),
      );
    await openSettings();
    await expect(inApp).toBeChecked(ready);
    await switchInApp();
    await page.reload({ waitUntil: "commit" });
    await expect(inApp).toBeVisible(ready);
    await expect(inApp).not.toBeChecked(ready);
    await expect(
      page.getByRole("checkbox", { name: "Mentions In-app", exact: true }),
    ).toBeChecked(ready);

    const emailOnlyTaskId = await assign(EMAIL_ONLY_TASK);
    await expect
      .poll(async () => await announcedByEmail([EMAIL_ONLY_TASK]), {
        ...ready,
        message: "a task kept out of the app is still announced by email",
      })
      .toEqual([EMAIL_ONLY_TASK]);
    // Its email was due earlier than the one that just arrived.
    expect(
      await announcedByEmail([...unreadTasks, READ_AT_ONCE_TASK]),
      "the task read at once is not announced, and no other one twice",
    ).toEqual(unreadTasks);
    const listed = (await readInbox()).items.map(({ entityId }) => entityId);
    expect(
      listed,
      "a kind turned off in the app stays out of the list",
    ).not.toContain(emailOnlyTaskId);
    expect(listed).toHaveLength(4);

    // 4. Turned on again, the next task shows; the one in between does not.
    await switchInApp();
    const lastTaskId = await assign(LAST_TASK);
    await waitForInbox(5);
    await page.goto("/workspaces", { waitUntil: "commit" });
    await bell("1 unread notification").click(ready);
    await expect(rows).toHaveCount(5, ready);
    const { items, unreadCount } = await readInbox();
    expect(unreadCount).toBe(1);
    expect(items.at(0)?.entityId).toBe(lastTaskId);
    expect(items.map(({ entityId }) => entityId)).not.toContain(
      emailOnlyTaskId,
    );
  },
);
