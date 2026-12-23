import { panic } from "better-result";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPost, apiPut } from "../helpers/api";
import {
  archiveMatter,
  BILLING_CURRENCY,
  createBilledClient,
  createBilledMatter,
  ensureIssuingSetup,
} from "../helpers/billing";
import type { ApiOk } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;

const NARRATIVE = "Negotiated the supply agreement";
// 1.5 hours at 3,600.00, and 21 % VAT on it, in minor units.
const NET = 540_000;
const VAT = 113_400;
const TOTAL = 653_400;

test(
  "approved time becomes one issued invoice when the issuing reply is lost",
  { tag: CORE_WORKFLOW.invoiceIssue },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await ensureIssuingSetup(request);
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "supply-agreement",
      clientId: client.id,
    });
    try {
      // The whole day has passed in every time zone the servers may use.
      const dateWorked = Temporal.Now.plainDateISO("UTC")
        .subtract({ days: 1 })
        .toString();
      const entry = await apiPut<ApiOk<"v1/time-entries/:workspaceId", "put">>(
        request,
        `/time-entries/${matter.id}`,
        {
          dateWorked,
          timezoneId: "UTC",
          durationMinutes: 90,
          narrative: NARRATIVE,
        },
      );
      await apiPost(request, "/time-entries/approve", { ids: [entry.id] });

      await page.goto(`/workspaces/${matter.id}/invoices/new`, {
        waitUntil: "commit",
      });
      await expect(page.getByText(NARRATIVE)).toBeVisible(ready);
      await page
        .getByRole("button", { name: "Continue to details" })
        .click(ready);
      await page
        .getByRole("button", { name: "Continue to issue" })
        .click(ready);
      await expect(
        page.getByText(
          /^Excl\. VAT \D*5,400\.00\D* · VAT \D*1,134\.00\D* · Total \D*6,534\.00/u,
        ),
      ).toBeVisible(ready);

      // Issue through the real endpoint, then drop only its reply. The page
      // must find the issued invoice itself, never issue it again.
      const transition = new RegExp(
        `/v1/invoices/${matter.id}/[^/]+/transition/?$`,
        "u",
      );
      const sent: string[] = [];
      page.on("request", (outgoing) => {
        if (transition.test(new URL(outgoing.url()).pathname)) {
          sent.push(outgoing.method());
        }
      });
      await page.route(
        (url) => transition.test(url.pathname),
        async (route) => {
          const committed = await route.fetch(ready);
          expect(committed.ok()).toBe(true);
          await route.abort("connectionreset");
        },
        { times: 1 },
      );
      await page
        .getByRole("button", { name: "Issue invoice", exact: true })
        .click(ready);
      await expect(
        page.getByRole("heading", { name: /^Invoice \S+ issued$/u }),
      ).toBeVisible(ready);
      // Nobody is told that an issued invoice could not be issued.
      await expect(
        page.getByText("The draft was saved but could not be issued."),
      ).toHaveCount(0);
      expect(sent.filter((method) => method === "POST")).toHaveLength(1);

      const { items } = await apiGet<ApiOk<"v1/invoices/:workspaceId", "get">>(
        request,
        `/invoices/${matter.id}`,
      );
      expect(items).toHaveLength(1);
      const { id } = items.at(0) ?? panic("The invoice was not saved");
      const read = async () =>
        await apiGet<Invoice>(request, `/invoices/${matter.id}/${id}`);
      const issued = await read();
      expect(issued).toMatchObject({
        status: "finalized",
        currency: BILLING_CURRENCY,
        buyerName: client.displayName,
        netAmount: NET,
        vatAmount: VAT,
        totalAmount: TOTAL,
      });
      expect(issued.invoiceNumber).toBeTruthy();
      expect(issued.lines).toHaveLength(1);

      await page
        .getByRole("link", { name: "Open invoice", exact: true })
        .click(ready);
      await page.waitForURL(`**/invoices/${id}`, ready);
      await page.reload({ waitUntil: "commit" });
      await expect(
        page.getByRole("heading", {
          name: issued.invoiceNumber ?? panic("The invoice has no number"),
          exact: true,
        }),
      ).toBeVisible(ready);
      await expect(page.getByText("6,534.00").first()).toBeVisible(ready);
      expect(await read()).toEqual(issued);
      const billed = await apiGet<
        ApiOk<"v1/time-entries/:workspaceId/:id", "get">
      >(request, `/time-entries/${matter.id}/${entry.id}`);
      expect(billed.status).toBe("billed");
    } finally {
      await archiveMatter(request, matter.id);
    }
  },
);
