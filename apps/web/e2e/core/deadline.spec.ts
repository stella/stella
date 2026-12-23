import { panic } from "better-result";
import { randomUUID } from "node:crypto";

import { CALENDAR_TASK_DATE } from "@stll/api-contract/entity-views";
import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPost, apiPut } from "../helpers/api";
import { readOrganizationSession, test } from "../helpers/member-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

type DeadlinePreview = ApiOk<
  "v1/workspaces/:workspaceId/deadlines/preview",
  "post"
>;
type ProposedDeadline = ApiOk<"v1/workspaces/:workspaceId/deadlines", "post">;
type ConfirmedDeadline = ApiOk<
  "v1/workspaces/:workspaceId/deadlines/:deadlineId/confirmations",
  "post"
>;
type DeadlineList = ApiOk<"v1/workspaces/:workspaceId/deadlines", "get">;
type TaskDetail = ApiOk<"v1/tasks/:workspaceId/:taskId", "get">;
type CalendarTasks = ApiOk<"v1/tasks/:workspaceId/calendar", "post">;
type CreatedView = ApiOk<"v1/views/:workspaceId", "put">;

const DEADLINE_LABEL = "File regional court appeal";

test(
  "a statutory deadline moves past a public holiday and appears in agenda and calendar",
  { tag: CORE_WORKFLOW.deadline },
  async ({ member, page, request }, testInfo) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const colleagueSession = await readOrganizationSession(member.api);
    const matter = await createTestWorkspace(request, "appeal-filing", {
      memberUserIds: [member.userId],
    });
    try {
      const calendarView = await apiPut<CreatedView>(
        request,
        `/views/${matter.id}`,
        {
          id: randomUUID(),
          name: "Deadlines calendar",
          layout: {
            version: 1,
            type: "calendar",
            datePropertyId: CALENDAR_TASK_DATE.DUE,
            mode: "month",
            filters: [],
            sorts: [],
            hiddenProperties: [],
          },
        },
      );

      // 15 days from April 16 lands nominally on May 1 (Czech Labour Day), so
      // the statutory engine must move the due date past the public holiday.
      const nextYear = Temporal.Now.plainDateISO("UTC").year + 1;
      const holidayDate = `${nextYear}-05-01`;
      const triggerDate = `${nextYear}-04-16`;

      const preview = await apiPost<DeadlinePreview>(
        request,
        `/workspaces/${matter.id}/deadlines/preview`,
        {
          jurisdiction: "CZ",
          triggerDate,
          period: { amount: 15, unit: "day" },
        },
      );
      expect(preview.computation.nominalEndDate).toBe(holidayDate);
      expect(
        preview.computation.computedDate > holidayDate,
        "statutory deadline moves past public holiday",
      ).toBe(true);
      expect(
        preview.computation.shifts.some(
          (shift) =>
            shift.date === holidayDate &&
            shift.reason.type === "public_holiday",
        ),
      ).toBe(true);

      const proposed = await apiPost<ProposedDeadline>(
        request,
        `/workspaces/${matter.id}/deadlines`,
        {
          label: DEADLINE_LABEL,
          jurisdiction: "CZ",
          triggerDate,
          period: { amount: 15, unit: "day" },
          source: {
            type: "lawyer_instruction",
            instruction: "Regional court order served by data box",
          },
        },
      );
      expect(proposed.status).toBe("proposed");
      expect(proposed.computation.computedDate).toBe(
        preview.computation.computedDate,
      );

      const confirmed = await apiPost<ConfirmedDeadline>(
        request,
        `/workspaces/${matter.id}/deadlines/${proposed.id}/confirmations`,
        {},
      );
      expect(confirmed.status).toBe("confirmed");
      const taskId =
        confirmed.taskId ?? panic("Confirmed deadline created no task");
      const computedDate = confirmed.computation.computedDate;

      // Assign the confirmed deadline task to the colleague in the matter UI.
      await page.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
      const upcoming = page.locator("section").filter({
        has: page.getByRole("heading", {
          name: "Upcoming agenda",
          exact: true,
        }),
      });
      const agendaItem = upcoming.getByRole("button", {
        name: DEADLINE_LABEL,
      });
      await expect(agendaItem).toBeVisible(ready);
      await agendaItem.click(ready);

      const pane = page.locator('[data-slot="inspector-dock-pane"]');
      await pane
        .getByRole("button", { name: "Add assignee", exact: true })
        .click(ready);
      const assigneeInput = page.getByRole("combobox", {
        name: "Add assignee",
      });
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

      const stored = await apiGet<TaskDetail>(
        request,
        `/tasks/${matter.id}/${taskId}`,
      );
      expect({
        dueDate: stored.dueDate?.slice(0, 10) ?? null,
        assigned: stored.assignees.some(
          (assignee) => assignee.user?.id === member.userId,
        ),
      }).toEqual({ dueDate: computedDate, assigned: true });

      // Open the matter's calendar view and verify the calendar query places the
      // deadline on the shifted working day, never on the holiday itself.
      await page.goto(`/workspaces/${matter.id}/${calendarView.id}`, {
        waitUntil: "commit",
      });
      await expect(
        page.getByRole("button", { name: "Today", exact: true }),
      ).toBeVisible(ready);
      const calendarResult = await apiPost<CalendarTasks>(
        request,
        `/tasks/${matter.id}/calendar`,
        {
          dateFrom: `${nextYear}-05-01T00:00:00.000Z`,
          dateTo: `${nextYear}-05-31T23:59:59.999Z`,
          datePropertyIds: [CALENDAR_TASK_DATE.DUE],
        },
      );
      const calendarItem = calendarResult.tasks.find(
        (item) => item.taskId === taskId,
      );
      expect(calendarItem).toBeDefined();
      expect(calendarItem?.dueDate?.slice(0, 10)).toBe(computedDate);
      expect(calendarItem?.dueDate?.slice(0, 10)).not.toBe(holidayDate);

      // Reload overview and verify the deadline persists in agenda and storage.
      await page.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
      await expect(agendaItem).toBeVisible(ready);

      const storedDeadlines = await apiGet<DeadlineList>(
        request,
        `/workspaces/${matter.id}/deadlines`,
      );
      expect(
        storedDeadlines.deadlines.find((item) => item.id === proposed.id),
      ).toMatchObject({
        id: proposed.id,
        label: DEADLINE_LABEL,
        status: "confirmed",
        computation: { computedDate },
        taskId,
      });
    } finally {
      await deleteTestWorkspace(request, matter.id, {
        leave: { page, testInfo },
      });
    }
  },
);
