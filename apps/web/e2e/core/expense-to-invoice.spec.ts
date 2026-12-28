import { panic } from "better-result";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPatchStatus, apiPut } from "../helpers/api";
import {
  createBilledClient,
  createBilledMatter,
  createSeller,
  pressNext,
  setUpBilling,
} from "../helpers/billing";
import { e2eEnv } from "../helpers/env";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";

type Expenses = ApiOk<"v1/expenses/:workspaceId", "get">;
type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;

const DESCRIPTION = "Certified translation of the shareholders' agreement";
// 120.00 paid, 10 % markup and 21 % VAT on the marked-up amount, in cents.
const PAID = 12_000;
const MARKUP = 10;
const NET = 13_200;
const VAT = 2772;
const TOTAL = 15_972;

test(
  "a colleague's expense is approved by a second person and invoiced once in its own currency",
  { tag: CORE_WORKFLOW.expenseToInvoice },
  async ({ browser, browserErrors, colleague: member, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await setUpBilling(request);
    await createSeller(request);
    await apiPut(
      member.api,
      "/organization-settings/feature-enrolments/time-billing",
      {},
    );
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "share-transfer",
      clientId: client.id,
      memberUserIds: [member.userId],
    });
    const workItem = "Translate the agreement";
    const task = await apiPut<ApiOk<"v1/tasks/:workspaceId", "put">>(
      request,
      `/tasks/${matter.id}`,
      { name: workItem },
    );
    // Only someone who reads the matter's billing can list its expenses.
    const expenses = async () =>
      (await apiGet<Expenses>(request, `/expenses/${matter.id}`)).items;
    expect(await expenses()).toEqual([]);

    const colleagueContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: await member.api.storageState(),
    });
    const stopWatching = watchColleague(colleagueContext);
    const colleague = await colleagueContext.newPage();
    const detachErrors = browserErrors.trackPage(colleague);
    const approve = { name: "Approve", exact: true };
    try {
      await colleague.goto(`/workspaces/${matter.id}/timesheets`, {
        waitUntil: "commit",
      });
      await expect(
        colleague
          .getByRole("button", { name: "Log time", exact: true })
          .first(),
      ).toBeEnabled(ready);
      const logTime = colleague.getByRole("dialog", { name: "Log time" });
      // The shortcut works once the page has registered it.
      await expect(async () => {
        await colleague.keyboard.press("ControlOrMeta+Alt+T");
        await expect(logTime).toBeVisible();
      }).toPass(ready);
      const matterField = logTime.getByRole("combobox", { name: "Matter" });
      await matterField.fill(matter.name, ready);
      await colleague
        .getByRole("option", { name: matter.name })
        .first()
        .click(ready);
      await logTime
        .getByRole("textbox", { name: "Duration", exact: true })
        .fill("60 min");
      await logTime
        .getByRole("textbox", { name: "Description", exact: true })
        .fill("Checked the translation against the original");
      await logTime
        .getByRole("button", { name: "Save and add expense", exact: true })
        .click(ready);

      const form = colleague.getByRole("dialog", { name: "Add expense" });
      await form.getByRole("combobox", { name: "Matter" }).click(ready);
      await colleague
        .getByRole("option", { name: workItem, exact: true })
        .click(ready);
      await form.getByRole("textbox", { name: "Amount" }).fill("120.00");
      await form.getByRole("textbox", { name: "Currency" }).fill("EUR");
      await form
        .getByRole("textbox", { name: "Description", exact: true })
        .fill(DESCRIPTION);
      await form
        .getByRole("spinbutton", { name: "Markup (%)" })
        .fill(String(MARKUP));
      await form
        .getByRole("button", { name: "Save", exact: true })
        .click(ready);
      await expect(form).toBeHidden(ready);

      const recorded = await expenses();
      expect(recorded).toHaveLength(1);
      const { id } = recorded.at(0) ?? panic("The expense was not saved");
      const stated = {
        id,
        userId: member.userId,
        matterId: task.entityId,
        amount: PAID,
        currency: "EUR",
        markup: MARKUP,
        description: DESCRIPTION,
        billable: true,
      };
      expect(recorded.at(0)).toMatchObject({ ...stated, status: "draft" });

      // Whoever recorded it is neither offered the approval nor granted it.
      await colleague.goto(
        `/workspaces/${matter.id}/timesheets?view=approvals`,
        {
          waitUntil: "commit",
        },
      );
      await expect(
        colleague
          .getByRole("button", { name: "Log time", exact: true })
          .first(),
      ).toBeVisible(ready);
      await expect(colleague.getByRole("button", approve)).toHaveCount(0);
      expect(
        await apiPatchStatus(member.api, `/expenses/${matter.id}`, {
          id,
          status: "approved",
        }),
        "recording an expense gives no right to approve it",
      ).toBe(403);
      expect((await expenses()).at(0)).toMatchObject({
        ...stated,
        status: "draft",
      });

      // A draft is not billable yet.
      const compose = `/workspaces/${matter.id}/invoices/new`;
      const nothingToBill = page.getByText(
        "Nothing to invoice yet. Approve time entries or expenses on this matter to bill them.",
      );
      await page.goto(compose, { waitUntil: "commit" });
      await expect(nothingToBill).toBeVisible(ready);

      await page.goto(`/workspaces/${matter.id}/timesheets?view=approvals`, {
        waitUntil: "commit",
      });
      await expect(page.getByText(DESCRIPTION)).toBeVisible(ready);
      await page.getByRole("button", approve).click(ready);
      await expect(page.getByRole("button", approve)).toBeHidden(ready);
      await expect(page.getByText("Approved", { exact: true })).toBeVisible(
        ready,
      );
      const approved = await expenses();
      expect(approved).toHaveLength(1);
      expect(approved.at(0)).toMatchObject({ ...stated, status: "approved" });

      await page.goto(compose, { waitUntil: "commit" });
      const offered = page.getByRole("row").filter({ hasText: DESCRIPTION });
      await expect(offered).toHaveCount(1, ready);
      await expect(offered).toContainText("€132.00");
      await page
        .getByRole("button", { name: "Continue to details", exact: true })
        .click(ready);
      await pressNext(
        page.getByRole("button", { name: "Continue to issue", exact: true }),
        ready,
      );
      await expect(
        page.getByRole("heading", { name: "€159.72", exact: true }),
      ).toBeVisible(ready);
      await expect(
        page.getByText("Excl. VAT €132.00 · VAT €27.72"),
      ).toBeVisible(ready);
      await pressNext(
        page.getByRole("button", { name: "Save as draft", exact: true }),
        ready,
      );
      await page
        .getByRole("link", { name: "Open invoice", exact: true })
        .click(ready);
      await expect(
        page.getByRole("textbox", { name: "Description", exact: true }),
      ).toHaveValue(DESCRIPTION, ready);

      await page.reload({ waitUntil: "commit" });
      await expect(
        page.getByRole("textbox", { name: "Description", exact: true }),
      ).toHaveValue(DESCRIPTION, ready);
      const { items } = await apiGet<ApiOk<"v1/invoices/:workspaceId", "get">>(
        request,
        `/invoices/${matter.id}`,
      );
      expect(items).toHaveLength(1);
      const { id: invoiceId } =
        items.at(0) ?? panic("The invoice was not saved");
      const invoice = await apiGet<Invoice>(
        request,
        `/invoices/${matter.id}/${invoiceId}`,
      );
      expect(invoice).toMatchObject({
        status: "draft",
        currency: "EUR",
        netAmount: NET,
        vatAmount: VAT,
        totalAmount: TOTAL,
      });
      expect(invoice.lines.map((line) => line.expenseId)).toEqual([id]);
      expect((await expenses()).at(0)).toMatchObject({
        ...stated,
        status: "billed",
      });

      // Billed work is not offered to a second invoice.
      await page.goto(compose, { waitUntil: "commit" });
      await expect(nothingToBill).toBeVisible(ready);
    } finally {
      stopWatching();
      detachErrors();
      await colleagueContext.close();
    }
  },
);
