import { panic } from "better-result";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet } from "../helpers/api";
import {
  BILLING_CURRENCY,
  createBilledMatter,
  HOURLY_RATE,
  setUpBilling,
} from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type Timers = ApiOk<"v1/time-timers", "get">;
type TimeEntries = ApiOk<"v1/time-entries/:workspaceId", "get">;
type TimeEntry = ApiOk<"v1/time-entries/:workspaceId/:id", "get">;
type SavedNarratives = ApiOk<"v1/saved-time-narratives", "get">;

const DRAFTING = "Drafted the lease amendment";
const CONFIRMED = "Drafted the lease amendment and its annex";
const CALL = "Answered a call about the deposit";
const WEEKLY = "Weekly status call with the client";
const WEEKLY_NAME = "Weekly call";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

test(
  "a timer survives a reload and a second timer and becomes one time entry",
  { tag: CORE_WORKFLOW.timeTimer },
  async ({ page, request }) => {
    await setUpBilling(request);
    const lease = await createBilledMatter(request, { label: "lease" });
    const deposit = await createBilledMatter(request, { label: "deposit" });
    const timers = async () =>
      (await apiGet<Timers>(request, "/time-timers")).items;
    const timerFor = async (matterId: string) =>
      (await timers()).find((timer) => timer.matterId === matterId) ??
      panic("The timer is gone");
    const entriesOf = async (matterId: string) =>
      (await apiGet<TimeEntries>(request, `/time-entries/${matterId}`)).items;

    const panel = page.getByRole("dialog", { name: "Timers", exact: true });
    const openTimers = async () => {
      await page
        .getByRole("button", { name: "Timers", exact: true })
        .click(ready);
      await expect(panel).toBeVisible(ready);
    };
    const inPanel = (name: string) =>
      panel.getByRole("button", { name, exact: true });
    // The timer the panel leads with has its actions in full; another one is
    // a row that keeps them in its menu.
    const leadTimer = (description: string) =>
      panel
        .locator("div")
        .filter({ hasText: description })
        .filter({
          has: page.getByRole("button", { name: "Log time", exact: true }),
        })
        .last();
    const timerRow = (description: string) =>
      panel.getByRole("listitem").filter({ hasText: description });
    const fillAndStart = async (matterName: string, description: string) => {
      await panel
        .getByRole("combobox", { name: "Matter", exact: true })
        .fill(matterName, ready);
      await page.getByRole("option", { name: matterName }).click(ready);
      await panel
        .getByRole("textbox", { name: "Narrative", exact: true })
        .fill(description);
      await inPanel("Start timer").click(ready);
      await expect(
        leadTimer(description).getByRole("button", {
          name: "Pause",
          exact: true,
        }),
      ).toBeVisible(ready);
    };

    const start = async (matterName: string, description: string) => {
      await inPanel("Start timer").click(ready);
      await fillAndStart(matterName, description);
    };

    await page.goto(`/workspaces/${lease.id}/timesheets`, {
      waitUntil: "commit",
    });
    // With no timer, the sidebar row opens the panel at its start form.
    const startInSidebar = page.getByRole("button", {
      name: "Start timer",
      exact: true,
    });
    await startInSidebar.focus(ready);
    await startInSidebar.click(ready);
    await expect(panel).toBeVisible(ready);
    await fillAndStart(lease.name, DRAFTING);
    const started = await timerFor(lease.id);
    expect(started).toMatchObject({ state: "running", description: DRAFTING });

    // The time runs on while the page is closed.
    await page.reload({ waitUntil: "commit" });
    await openTimers();
    await expect(leadTimer(DRAFTING)).toBeVisible(ready);
    expect(await timerFor(lease.id)).toEqual(started);

    await start(deposit.name, CALL);
    await expect(
      timerRow(DRAFTING).getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible(ready);
    const call = await timerFor(deposit.id);
    expect(call.state).toBe("running");
    const paused = await timerFor(lease.id);
    expect(paused.state).toBe("paused");
    const worked = Temporal.Instant.from(call.startedAt).since(
      Temporal.Instant.from(started.startedAt),
    );
    // Whole seconds are kept, so the two differ by less than one.
    expect(
      Math.abs(paused.accumulatedSeconds - worked.total("seconds")),
      "the paused timer keeps the time worked",
    ).toBeLessThanOrEqual(1);

    await leadTimer(CALL)
      .getByRole("button", { name: "Discard timer", exact: true })
      .click(ready);
    await expect(
      panel.getByText(
        "This removes the timer and its recorded time without saving a time entry.",
      ),
    ).toBeVisible(ready);
    await inPanel("Discard timer").click(ready);
    await expect(leadTimer(DRAFTING)).toBeVisible(ready);
    await expect(panel.getByText(CALL)).toHaveCount(0);
    expect(await timers()).toEqual([paused]);

    await leadTimer(DRAFTING)
      .getByRole("button", { name: "Resume", exact: true })
      .click(ready);
    await expect(
      leadTimer(DRAFTING).getByRole("button", { name: "Pause", exact: true }),
    ).toBeVisible(ready);
    await leadTimer(DRAFTING)
      .getByRole("button", { name: "Log time", exact: true })
      .click(ready);
    const narrative = panel.getByRole("textbox", {
      name: "Narrative",
      exact: true,
    });
    await expect(narrative).toHaveValue(DRAFTING, ready);
    await narrative.fill(CONFIRMED);
    await inPanel("Log time").click(ready);
    // The last timer takes the panel with it.
    await expect(panel).toBeHidden(ready);

    expect(await timers()).toEqual([]);
    expect(await entriesOf(deposit.id)).toEqual([]);
    const [entry = panic("The timer left no time entry"), ...others] =
      await entriesOf(lease.id);
    expect(others).toEqual([]);
    const readEntry = async () =>
      await apiGet<TimeEntry>(request, `/time-entries/${lease.id}/${entry.id}`);
    const saved = await readEntry();
    expect(saved).toMatchObject({
      narrative: CONFIRMED,
      source: "timer",
      status: "draft",
      billable: true,
      rateAtEntry: HOURLY_RATE,
      currency: BILLING_CURRENCY,
    });
    expect(saved.durationMinutes).toBeGreaterThanOrEqual(1);

    // A description used every week is kept under a name and picked later.
    await page.reload({ waitUntil: "commit" });
    await expect(page.getByText(CONFIRMED).first()).toBeVisible(ready);
    const form = page.getByRole("dialog", { name: "Log time" });
    const description = form.getByRole("textbox", {
      name: "Description",
      exact: true,
    });
    const openForm = async () => {
      await page
        .getByRole("button", { name: "Log time", exact: true })
        .first()
        .click(ready);
      await form
        .getByRole("textbox", { name: "Duration", exact: true })
        .fill("1", ready);
    };
    const saveForm = async () => {
      await form
        .getByRole("button", { name: "Save", exact: true })
        .click(ready);
      await expect(form).toBeHidden(ready);
    };
    await openForm();
    await description.fill(WEEKLY);
    await form
      .getByRole("button", { name: "Save narrative", exact: true })
      .click(ready);
    const naming = page.getByRole("dialog", {
      name: "Save narrative",
      exact: true,
    });
    await naming
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(WEEKLY_NAME, ready);
    await naming
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(naming).toBeHidden(ready);
    await saveForm();
    const { items: kept } = await apiGet<SavedNarratives>(
      request,
      "/saved-time-narratives",
    );
    expect(kept).toHaveLength(1);
    expect(kept.at(0)).toMatchObject({ name: WEEKLY_NAME, narrative: WEEKLY });

    await page.reload({ waitUntil: "commit" });
    await expect(page.getByText(WEEKLY).first()).toBeVisible(ready);
    await openForm();
    await form
      .getByRole("button", { name: "Saved narratives", exact: true })
      .click(ready);
    await page
      .getByRole("button", { name: WEEKLY_NAME, exact: true })
      .click(ready);
    await expect(description).toHaveValue(WEEKLY, ready);
    await saveForm();
    expect(
      (await entriesOf(lease.id)).map((logged) => logged.narrative).toSorted(),
    ).toEqual([CONFIRMED, WEEKLY, WEEKLY]);
    expect(await readEntry()).toEqual(saved);
  },
);
