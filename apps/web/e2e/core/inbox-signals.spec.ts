import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Temporal } from "@stll/time";

import { apiGet, apiUploadDocx, apiWrite } from "../helpers/api";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type Signals = ApiOk<"v1/signals", "get">;
type Signal = ApiOk<"v1/signals/:signalId", "get">;
type Tasks = ApiOk<"v1/tasks", "get">;
type TaskDetail = ApiOk<"v1/tasks/:workspaceId/:taskId", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const FILE_NAME = "Workshop lease.docx";
const DEADLINE = "Return the workshop keys";
const DAYS_TO_DEADLINE = 45;
const PERMIT = "Check the parking permit";
const LETTERHEAD = "Reorder the letterhead paper";
const REASON = "The office manager orders the paper.";

test(
  "a deadline found in a contract and two requests leave the Inbox as work, an assignment and a refusal",
  { tag: CORE_WORKFLOW.inboxSignals },
  async ({ colleague, page, request }) => {
    const { user: colleagueUser } = await readOrganizationSession(
      colleague.api,
    );
    const matter = await createTestWorkspace(request, "workshop-lease", {
      memberUserIds: [colleague.userId],
    });
    const ask = async (title: string, description: string) =>
      await apiWrite(request, {
        method: "post",
        path: "v1/signals/requests",
        body: { title, description },
      });
    const permit = await ask(PERMIT, "It has to cover both vans.");
    const letterhead = await ask(LETTERHEAD, "Two boxes are left.");
    const dueDate = Temporal.Now.plainDateISO("UTC")
      .add({ days: DAYS_TO_DEADLINE })
      .toString();
    const clause = `shall return the workshop keys by ${dueDate}`;
    await apiUploadDocx(request, matter.id, matter.filePropertyId, {
      name: FILE_NAME,
      mimeType: DOCX_MIME_TYPE,
      buffer: await docxWithParagraphs([
        "The landlord lets the workshop in the rear courtyard to the tenant for storing tools and repairing bicycles.",
        "The rent includes water and heating. Electricity is billed by its supplier to the tenant directly.",
        `When the lease ends, the tenant ${clause}.`,
      ]),
    });

    // The document is read and searched for deadlines in the background.
    const found = async () =>
      (await apiGet<Signals>(request, `/signals?matterId=${matter.id}`)).items;
    await expect
      .poll(async () => (await found()).map(({ title }) => title), ready)
      .toEqual([`${DEADLINE} due ${dueDate}`]);
    const [deadline] = await found();
    const readSignal = async (id: string) =>
      await apiGet<Signal>(request, `/signals/${id}`);

    const card = (title: string) =>
      page.locator("[data-kanban-card]").filter({
        has: page.getByRole("button", { name: title, exact: true }),
      });
    const deadlineCard = card(`${DEADLINE} due ${dueDate}`);
    const openInbox = async () => {
      await page.goto("/inbox", { waitUntil: "commit" });
    };
    const show = async (view: "New" | "Snoozed" | "Resolved") => {
      await page.getByRole("combobox", { name: /^Suggestions:/u }).click(ready);
      await page.getByRole("option", { name: view, exact: true }).click(ready);
    };

    await openInbox();
    await deadlineCard
      .getByRole("button", { name: `${DEADLINE} due ${dueDate}`, exact: true })
      .click(ready);
    await expect(
      page
        .locator('[data-slot="inspector-dock-pane"]')
        .getByText(clause, { exact: true }),
      "the suggestion shows the passage it rests on",
    ).toBeVisible(ready);

    // The deadline is created, but the person never gets the reply.
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        pathname === `/v1/signals/${deadline?.id ?? ""}/acceptances`,
      async (route) => {
        if (route.request().method() !== "POST") {
          await route.fallback();
          return;
        }
        const reply = await route.fetch(ready);
        expect(reply.ok()).toBe(true);
        await route.abort("connectionreset");
        replyLost = true;
      },
    );
    await deadlineCard
      .getByRole("button", { name: "Accept", exact: true })
      .click(ready);
    await expect.poll(() => replyLost, ready).toBe(true);
    await expect(
      page.getByRole("heading", { name: /^Network error\./u }),
      "the person hears that the reply is missing",
    ).toBeVisible(ready);
    await openInbox();
    await expect(card(PERMIT)).toBeVisible(ready);
    await expect(
      page.getByText(DEADLINE, { exact: true }).first(),
      "the deadline is work in the Inbox now",
    ).toBeVisible(ready);
    await expect(deadlineCard).toHaveCount(0);
    const { items: tasks } = await apiGet<Tasks>(
      request,
      `/tasks?matterId=${matter.id}&assignee=any&openOnly=false`,
    );
    expect(tasks, "the lost reply leaves one deadline").toHaveLength(1);
    expect(
      await apiGet<TaskDetail>(
        request,
        `/tasks/${matter.id}/${tasks.at(0)?.id ?? ""}`,
      ),
      "the deadline keeps the date the contract names",
    ).toMatchObject({ name: DEADLINE, agendaKind: "deadline", dueDate });

    // One request is put off, and then a colleague takes it.
    await card(PERMIT)
      .getByRole("button", { name: "Snooze", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Until next week", exact: true })
      .click(ready);
    await expect(card(PERMIT)).toHaveCount(0, ready);
    await openInbox();
    await expect(card(LETTERHEAD)).toBeVisible(ready);
    await expect(card(PERMIT)).toHaveCount(0);
    const snoozed = await readSignal(permit.id);
    expect(snoozed.status).toBe("snoozed");
    expect(
      Date.parse(snoozed.snoozedUntil ?? ""),
      "it comes back later than it was put off",
    ).toBeGreaterThan(Date.parse(snoozed.updatedAt));
    await show("Snoozed");
    await expect(card(PERMIT)).toContainText("Snoozed until", ready);
    await card(PERMIT)
      .getByRole("button", { name: "Assign", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: colleagueUser.name, exact: true })
      .click(ready);
    await expect(card(PERMIT)).toHaveCount(0, ready);

    // The other one is refused, with the reason.
    await show("New");
    await card(LETTERHEAD)
      .getByRole("button", { name: "Dismiss", exact: true })
      .click(ready);
    const refusal = page.getByRole("dialog").filter({
      has: page.getByRole("textbox", { name: "Reason (optional)" }),
    });
    await refusal.getByRole("textbox").fill(REASON, ready);
    await refusal
      .getByRole("button", { name: "Dismiss", exact: true })
      .click(ready);
    await expect(card(LETTERHEAD)).toHaveCount(0, ready);

    await openInbox();
    await show("Resolved");
    await expect(card(PERMIT)).toContainText("Accepted", ready);
    await expect(deadlineCard).toContainText("Accepted", ready);
    await expect(card(LETTERHEAD)).toContainText("Dismissed", ready);
    expect(await readSignal(permit.id)).toMatchObject({
      status: "accepted",
      assigneeUserId: colleague.userId,
      snoozedUntil: null,
    });
    expect(await readSignal(letterhead.id)).toMatchObject({
      status: "dismissed",
      dismissReason: REASON,
    });
    const assigned = await apiGet<Signals>(
      colleague.api,
      "/signals?view=resolved&assignedToMe=true",
    );
    expect(
      assigned.items.map(({ title }) => title),
      "the colleague finds the request under their name",
    ).toEqual([PERMIT]);
  },
);
