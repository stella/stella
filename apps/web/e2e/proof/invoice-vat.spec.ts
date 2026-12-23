import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { apiGet, apiPatchStatus, apiPost, apiPut } from "../helpers/api";
import {
  BILLING_CURRENCY,
  createApprovedTime,
  createBilledClient,
  createBilledMatter,
  setUpBilling,
} from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import { setPresentationPrefs } from "../helpers/presentation-prefs";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const REFUSAL =
  "The VAT of some lines no longer matches the invoice's seller, client and date.";
const SELLER = {
  legalName: "Hartvich a partneři, advokátní kancelář, s.r.o.",
  registrationId: "14710498",
  registerEntry: "C 371204 vedená u Městského soudu v Praze",
  addressLine1: "Vodičkova 700/30",
  city: "Praha",
  postalCode: "110 00",
  country: "CZ",
  defaultCurrency: BILLING_CURRENCY,
};

const LOOKS = [
  { look: "desktop-light", theme: "light", phone: false },
  { look: "desktop-dark", theme: "dark", phone: false },
  { look: "phone-light", theme: "light", phone: true },
  { look: "phone-dark", theme: "dark", phone: true },
] as const;

for (const { look, theme, phone } of LOOKS) {
  test.describe(look, () => {
    test.use({
      colorScheme: theme,
      deviceScaleFactor: 2,
      hasTouch: phone,
      isMobile: phone,
      viewport: phone
        ? { width: 390, height: 844 }
        : { width: 1440, height: 900 },
    });

    test("a draft whose seller became a VAT payer", async ({
      page,
      request,
      baseURL,
      browserErrors,
    }, testInfo) => {
      const shoot = async (shown: Page, name: string) => {
        await shown.evaluate(async () => await document.fonts.ready);
        await shown.screenshot({
          animations: "disabled",
          path: testInfo.outputPath(`${look}-${name}.png`),
        });
      };
      await setPresentationPrefs({
        context: page.context(),
        url: baseURL ?? panic("The capture requires a web base URL"),
        patch: { theme },
      });
      await setUpBilling(request);
      const seller = await apiPost<{ id: string }>(
        request,
        "/seller-profiles",
        SELLER,
      );
      const client = await createBilledClient(request);
      const matter = await createBilledMatter(request, {
        label: "supply-agreement",
        clientId: client.id,
      });
      const entry = await createApprovedTime(request, matter.id, {
        narrative: "Negotiated the supply agreement",
        durationMinutes: 90,
      });
      const { id } = await apiPut<ApiOk<"v1/invoices/:workspaceId", "put">>(
        request,
        `/invoices/${matter.id}`,
        {
          invoiceDate: entry.dateWorked,
          currency: BILLING_CURRENCY,
          timeEntryIds: [entry.id],
        },
      );
      expect(
        await apiPatchStatus(request, `/seller-profiles/${seller.id}`, {
          vatPayer: true,
          vatId: "CZ14710498",
        }),
      ).toBe(200);
      const read = async () =>
        await apiGet<Invoice>(request, `/invoices/${matter.id}/${id}`);
      expect(await read()).toMatchObject({
        status: "draft",
        totalAmount: 540_000,
      });

      const issue = page.getByRole("button", { name: "Finalize", exact: true });
      const recalculate = page.getByRole("button", {
        name: "Recalculate VAT",
        exact: true,
      });
      await page.goto(`/workspaces/${matter.id}/invoices/${id}`, {
        waitUntil: "commit",
      });
      await expect(page.getByText("5,400.00").first()).toBeVisible(ready);
      await shoot(page, "1-draft");

      browserErrors.expectCaptured(/status of 409 \(Conflict\)/u);
      await issue.click(ready);
      await expect(
        page.getByRole("alert").filter({ hasText: REFUSAL }),
      ).toBeVisible(ready);
      await expect(recalculate).toBeEnabled(ready);
      await recalculate.scrollIntoViewIfNeeded();
      await shoot(page, "2-refused");

      await recalculate.click();
      await expect(recalculate).toHaveCount(0, ready);
      await expect(page.getByText("6,534.00").first()).toBeVisible(ready);
      await shoot(page, "3-recalculated");
      expect(await read()).toMatchObject({
        status: "draft",
        totalAmount: 653_400,
      });

      await issue.click(ready);
      await expect
        .poll(async () => (await read()).status, ready)
        .toBe("finalized");
      await expect(issue).toHaveCount(0, ready);
      await shoot(page, "4-issued");
    });
  });
}
