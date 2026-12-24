import { panic } from "better-result";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPost, apiPut } from "../helpers/api";
import {
  BILLING_CURRENCY,
  createBilledMatter,
  HOURLY_RATE,
  setUpBilling,
} from "../helpers/billing";
import { e2eEnv } from "../helpers/env";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";

type TimeEntry = ApiOk<"v1/time-entries/:workspaceId/:id", "get">;

const NARRATIVE = "Reviewed the lease and drafted comments";

test(
  "a colleague's logged time is submitted and approved by a second person",
  { tag: CORE_WORKFLOW.timeApproval },
  async ({ browser, browserErrors, colleague: member, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const approver = await readOrganizationSession(request);
    expect(member.userId).not.toBe(approver.user.id);
    await setUpBilling(request);
    await apiPut(
      member.api,
      "/organization-settings/feature-enrolments/time-billing",
      {},
    );
    const matter = await createBilledMatter(request, {
      label: "lease-review",
      memberUserIds: [member.userId],
    });
    const colleagueContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: await member.api.storageState(),
    });
    const stopWatching = watchColleague(colleagueContext);
    const colleague = await colleagueContext.newPage();
    const detachErrors = browserErrors.trackPage(colleague);
    try {
      await colleague.goto(`/workspaces/${matter.id}/timesheets`, {
        waitUntil: "commit",
      });
      await colleague
        .getByRole("button", { name: "Log time", exact: true })
        .first()
        .click(ready);
      const form = colleague.getByRole("dialog", { name: "Log time" });
      await form.getByRole("spinbutton", { name: "Hours" }).fill("1");
      await form.getByRole("spinbutton", { name: "Minutes" }).fill("30");
      await form
        .getByRole("textbox", { name: "Description", exact: true })
        .fill(NARRATIVE);
      const [created] = await Promise.all([
        colleague.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            new URL(response.url()).pathname.replace(/\/$/u, "") ===
              `/v1/time-entries/${matter.id}`,
          ready,
        ),
        form.getByRole("button", { name: "Save", exact: true }).click(ready),
      ]);
      expect(created.ok()).toBe(true);
      await expect(form).toBeHidden(ready);

      const listed = await apiGet<ApiOk<"v1/time-entries/:workspaceId", "get">>(
        member.api,
        `/time-entries/${matter.id}`,
      );
      expect(listed.items).toHaveLength(1);
      const { id } = listed.items.at(0) ?? panic("The time was not saved");
      const read = async (api = request) =>
        await apiGet<TimeEntry>(api, `/time-entries/${matter.id}/${id}`);
      const logged = await read(member.api);
      expect(logged).toMatchObject({
        userId: member.userId,
        narrative: NARRATIVE,
        durationMinutes: 90,
        billable: true,
        status: "draft",
      });

      const entryRow = colleague
        .getByRole("listitem")
        .filter({ hasText: matter.name });
      await colleague.goto(`/time?date=${logged.dateWorked}`, {
        waitUntil: "commit",
      });
      await colleague
        .getByRole("button", { name: "Submit week", exact: true })
        .click(ready);
      await expect(
        entryRow.getByText("Submitted · Billable", { exact: true }),
      ).toBeVisible(ready);
      await expect
        .poll(async () => (await read()).status, ready)
        .toBe("submitted");

      // Only a second person decides: the timekeeper's own approval is refused.
      expect(
        await apiPost<ApiOk<"v1/time-entries/approve", "post">>(
          member.api,
          "/time-entries/approve",
          { ids: [id] },
        ),
      ).toEqual({
        results: [{ id, status: "refused", reason: "not_approver" }],
      });
      expect(await read()).toMatchObject({
        status: "submitted",
        approvedByUserId: null,
      });

      const approvals = `/time/approvals?date=${logged.dateWorked}&matter=${matter.id}`;
      await page.goto(approvals, { waitUntil: "commit" });
      const waiting = page.getByText(NARRATIVE, { exact: true });
      await expect(waiting).toBeVisible(ready);
      await page
        .getByRole("button", { name: "Approve 1 entry", exact: true })
        .click(ready);
      await expect(waiting).toBeHidden(ready);

      await page.reload({ waitUntil: "commit" });
      await expect(
        page.getByText("Nothing is waiting for approval this week."),
      ).toBeVisible(ready);
      expect(await read()).toMatchObject({
        status: "approved",
        userId: member.userId,
        approvedByUserId: approver.user.id,
        durationMinutes: 90,
        billedMinutes: 90,
        rateAtEntry: HOURLY_RATE,
        currency: BILLING_CURRENCY,
      });
      await colleague.reload({ waitUntil: "commit" });
      await expect(
        entryRow.getByText("Approved · Billable", { exact: true }),
      ).toBeVisible(ready);
    } finally {
      stopWatching();
      detachErrors();
      await colleagueContext.close();
    }
  },
);
