import { panic } from "better-result";

import { Temporal } from "@stll/time";

import { apiGet, apiPut, apiWrite } from "../../helpers/api";
import { readOrganizationSession } from "../../helpers/member-test";
import { test } from "../../helpers/own-organization-test";
import { openBrowserOf } from "../../helpers/people";
import type { ApiOk } from "../../helpers/route-mock";
import { expectSharepointOff } from "../../helpers/sharepoint-off";
import { nameSignedInUser } from "../../helpers/sign-in";
import { expect } from "../../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../../helpers/wait-budgets";
import { createTestWorkspace } from "../../helpers/workspace";
import { watchColleague } from "../evidence";
import { CORE_WORKFLOW } from "../workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const TASK_NAME = "File the statement of defence";
const COLLEAGUE = "Robin Vale";
const HANDOVER_REASON = "Robin takes over the court filings.";
const DEADLINE_REASON = "The court extended the period.";

test(
  "work with a hard deadline passes to a colleague, who confirms it, and each change keeps its reason",
  { tag: CORE_WORKFLOW.workHandover },
  async ({ browser, browserErrors, colleague, page, request }) => {
    expectSharepointOff(browserErrors);
    await nameSignedInUser(colleague.api, COLLEAGUE);
    const { user: owner } = await readOrganizationSession(request);
    const matter = await createTestWorkspace(request, "defence-filing", {
      memberUserIds: [colleague.userId],
    });
    const { entityId: taskId } = await apiPut<
      ApiOk<"v1/tasks/:workspaceId", "put">
    >(request, `/tasks/${matter.id}`, { name: TASK_NAME });
    const nextMonth = Temporal.Now.plainDateISO("UTC").add({ months: 1 });
    const firstDeadline = nextMonth.with({ day: 10 }).toString();
    const newDeadline = nextMonth.with({ day: 15 }).toString();
    await apiWrite(request, {
      method: "patch",
      path: "v1/work-obligations/:workspaceId/:entityId",
      params: { workspaceId: matter.id, entityId: taskId },
      body: { hardDeadlineDate: firstDeadline },
    });
    const work = async () => {
      const task = await apiGet<ApiOk<"v1/tasks/:workspaceId/:taskId", "get">>(
        request,
        `/tasks/${matter.id}/${taskId}`,
      );
      const obligation =
        task.workObligation ?? panic("The task carries no accountable work");
      return {
        owner: obligation.ownerUserId,
        status: obligation.status,
        deadline: obligation.hardDeadlineDate,
      };
    };
    expect(await work()).toEqual({
      owner: owner.id,
      status: "active",
      deadline: firstDeadline,
    });

    const openTask = async (tab: typeof page) => {
      await tab.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
      await tab
        .locator("section")
        .filter({
          has: tab.getByRole("heading", {
            name: "Upcoming agenda",
            exact: true,
          }),
        })
        .getByRole("button", { name: TASK_NAME, exact: true })
        .click(ready);
      return tab.locator('[data-slot="inspector-dock-pane"]');
    };
    const pane = await openTask(page);
    const handledBy = pane.getByRole("combobox", {
      name: "Handled by",
      exact: true,
    });
    const reason = pane.getByRole("textbox", {
      name: "Reason for change",
      exact: true,
    });
    await expect(reason).toBeVisible(ready);
    await expect(handledBy, "a handover needs its reason first").toBeDisabled();

    // The API saves the handover, and its reply gets lost.
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        pathname.replace(/\/$/u, "") ===
        `/v1/work-obligations/${matter.id}/${taskId}`,
      async (route) => {
        if (replyLost || route.request().method() !== "PATCH") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const saved = await route.fetch(ready);
        expect(saved.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await reason.fill(HANDOVER_REASON);
    await expect(handledBy).toBeEnabled(ready);
    await handledBy.click(ready);
    await handledBy.fill(COLLEAGUE);
    await page.getByRole("option").filter({ hasText: COLLEAGUE }).click(ready);
    await expect(
      pane.getByText("Ownership delegated", { exact: false }),
      "the saved handover shows although its reply was lost",
    ).toBeVisible(ready);
    await expect(handledBy).toHaveValue(COLLEAGUE, ready);
    await expect(
      pane.getByText(HANDOVER_REASON, { exact: true }),
      "the handover keeps its reason",
    ).toBeVisible(ready);
    expect(await work()).toEqual({
      owner: colleague.userId,
      status: "awaiting_acknowledgement",
      deadline: firstDeadline,
    });

    await reason.fill(DEADLINE_REASON);
    // The task has no due date, so only the hard deadline is named by a day.
    await pane
      .getByRole("button", { name: /^\D*\d{1,2}\D+\d{4}$/u })
      .click(ready);
    // The six weeks shown never hold a second 15th.
    await page
      .getByRole("dialog", { name: "Date picker" })
      .locator('[data-date$="-15"]')
      .click(ready);
    await expect
      .poll(work, { ...ready, message: "the hard deadline moved" })
      .toEqual({
        owner: colleague.userId,
        status: "awaiting_acknowledgement",
        deadline: newDeadline,
      });

    const other = await openBrowserOf({
      api: colleague.api,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(other.context);
    try {
      const theirs = await openTask(other.page);
      await expect(
        theirs.getByText(DEADLINE_REASON, { exact: true }),
      ).toBeVisible(ready);
      const acknowledge = theirs.getByRole("button", {
        name: "Acknowledge",
        exact: true,
      });
      await acknowledge.click(ready);
      await expect(
        theirs.getByText("Responsibility acknowledged", { exact: false }),
      ).toBeVisible(ready);
      await expect(acknowledge).toHaveCount(0);
    } finally {
      stopWatching();
      await other.close();
    }

    const reopened = await openTask(page);
    await expect(
      reopened
        .getByText("Responsibility acknowledged", { exact: false })
        .filter({ hasText: COLLEAGUE }),
      "the first owner sees who took the work over",
    ).toBeVisible(ready);
    for (const text of [HANDOVER_REASON, DEADLINE_REASON]) {
      await expect(reopened.getByText(text, { exact: true })).toBeVisible();
    }
    expect(await work(), "the confirmation is saved").toEqual({
      owner: colleague.userId,
      status: "active",
      deadline: newDeadline,
    });
  },
);
