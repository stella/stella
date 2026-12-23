import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { panic } from "better-result";

import { Temporal } from "@stll/time";

import cs from "../../src/i18n/langs/cs.json" with { type: "json" };
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import {
  apiGet,
  apiPatchStatus,
  apiPost,
  apiPut,
  E2E_API_ORIGIN,
} from "../helpers/api";
import {
  BILLING_CURRENCY,
  BILLING_TIME_ZONE,
  createApprovedTime,
  createBilledMatter,
  createSeller,
  setUpBilling,
} from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import { setPresentationPrefs } from "../helpers/presentation-prefs";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const CZECH_ADDRESS = {
  line1: "Masarykova 12",
  city: "Brno",
  postalCode: "602 00",
  country: "CZ",
};
const GERMAN_ADDRESS = {
  line1: "Beispielweg 1",
  city: "Berlin",
  postalCode: "10115",
  country: "DE",
};
const EXEMPTION = "art. 113 ust. 1 i 9 ustawy o VAT";
const CLIENT_NAME = "Zelená louka a.s.";
const CLIENT_VAT_ID = "CZ87654321";

const createContact = async (
  request: APIRequestContext,
  contact: Record<string, unknown>,
) => (await apiPut<{ id: string }>(request, "/contacts", contact)).id;

const createClient = async (
  request: APIRequestContext,
  details: Record<string, unknown>,
) =>
  await createContact(request, {
    type: "organization",
    displayName: CLIENT_NAME,
    organizationName: CLIENT_NAME,
    ...details,
  });

/** A Polish seller outside VAT: its invoices state why they charge none. */
const createPolishSeller = async (request: APIRequestContext) => {
  await apiPost(request, "/seller-profiles", {
    legalName: "Kancelaria Przykładowa sp. k.",
    taxId: "1234563218",
    vatPayer: false,
    addressLine1: "Wzorcowa 5",
    city: "Kraków",
    postalCode: "30-001",
    country: "PL",
    defaultCurrency: BILLING_CURRENCY,
  });
};

const createMatter = async (request: APIRequestContext, clientId: string) => {
  const matter = await createBilledMatter(request, {
    label: "supply-agreement",
    clientId,
  });
  const entry = await createApprovedTime(request, matter.id, {
    narrative: "Negotiated the supply agreement",
    durationMinutes: 90,
  });
  return { entry, matterId: matter.id };
};

/** A draft for a client, as "Save as draft" leaves it. */
const createDraft = async (request: APIRequestContext, clientId: string) => {
  const { entry, matterId } = await createMatter(request, clientId);
  const { id } = await apiPut<ApiOk<"v1/invoices/:workspaceId", "put">>(
    request,
    `/invoices/${matterId}`,
    {
      invoiceDate: entry.dateWorked,
      currency: BILLING_CURRENCY,
      timeEntryIds: [entry.id],
    },
  );
  const path = `/invoices/${matterId}/${id}`;
  return {
    path,
    url: `/workspaces/${matterId}/invoices/${id}`,
    read: async () => await apiGet<Invoice>(request, path),
  };
};

const field = (scope: Page | Locator, name: string) =>
  scope.getByRole("textbox", { name, exact: true });
const button = (scope: Page | Locator, name: string) =>
  scope.getByRole("button", { name, exact: true });

const LANGUAGES = [
  { language: "en", texts: en },
  { language: "cs", texts: cs },
] as const;
const LOOKS = [
  { look: "desktop-light", theme: "light", phone: false },
  { look: "desktop-dark", theme: "dark", phone: false },
  { look: "phone-light", theme: "light", phone: true },
  { look: "phone-dark", theme: "dark", phone: true },
] as const;

for (const { language, texts } of LANGUAGES) {
  for (const { look, theme, phone } of LOOKS) {
    test.describe(`${language} ${look}`, () => {
      test.use({
        colorScheme: theme,
        deviceScaleFactor: 2,
        hasTouch: phone,
        isMobile: phone,
        viewport: phone
          ? { width: 390, height: 844 }
          : { width: 1440, height: 900 },
      });

      const { apiCodes } = texts.errors;
      const { invoices, invoiceComposer } = texts.billing;

      test.beforeEach(async ({ page, request, baseURL }) => {
        await setPresentationPrefs({
          context: page.context(),
          url: baseURL ?? panic("The capture requires a web base URL"),
          patch: { theme },
        });
        const updated = await request.post(
          `${E2E_API_ORIGIN}/api/auth/update-user`,
          { data: { locale: language } },
        );
        expect(updated.ok(), await updated.text()).toBe(true);
      });

      const shooter =
        (page: Page, outputPath: (name: string) => string) =>
        async (name: string, shown?: Locator) => {
          await shown?.scrollIntoViewIfNeeded();
          await page.evaluate(async () => await document.fonts.ready);
          await page.screenshot({
            animations: "disabled",
            path: outputPath(`${language}-${look}-${name}.png`),
          });
        };

      const refusal = (page: Page, message: string) =>
        page.getByRole("alert").filter({ hasText: message });

      const issue = async (page: Page) =>
        await button(page, invoices.finalize).click(ready);

      const expectIssued = async (page: Page, read: () => Promise<Invoice>) => {
        await issue(page);
        await expect
          .poll(async () => (await read()).status, ready)
          .toBe("finalized");
        await expect(button(page, invoices.finalize)).toHaveCount(0, ready);
      };

      test("a person's billing details", async ({
        page,
        request,
      }, testInfo) => {
        const shoot = shooter(page, (name) => testInfo.outputPath(name));
        const id = await createContact(request, {
          type: "person",
          displayName: "Matouš Příkladný",
          firstName: "Matouš",
          lastName: "Příkladný",
          registrationNumber: "12345678",
          vatId: "CZ699001237",
          billingAddress: CZECH_ADDRESS,
        });
        await page.goto(`/contacts/${id}`, { waitUntil: "commit" });
        await expect(
          field(page, texts.contacts.fields.billingAddressCity),
        ).toHaveValue(CZECH_ADDRESS.city, ready);
        await shoot("person-1-top");
        await shoot(
          "person-2-billing-details",
          page.getByText(texts.common.vatId, { exact: true }).first(),
        );
      });

      test("the exemption reason", async ({
        page,
        request,
        browserErrors,
      }, testInfo) => {
        const shoot = shooter(page, (name) => testInfo.outputPath(name));
        await setUpBilling(request);
        await createPolishSeller(request);
        const clientId = await createClient(request, {
          billingAddress: CZECH_ADDRESS,
        });
        const reason = field(page, texts.eInvoice.exemptionReason);

        const { matterId } = await createMatter(request, clientId);
        await page.goto(`/workspaces/${matterId}/invoices/new`, {
          waitUntil: "commit",
        });
        await button(page, invoiceComposer.continueToDetails).click(ready);
        await expect(reason).toHaveValue("", ready);
        await shoot("reason-1-composer-empty", reason);
        await reason.fill(EXEMPTION);
        await button(page, invoiceComposer.continueToIssue).click();
        await expect(button(page, invoiceComposer.issueInvoice)).toBeEnabled(
          ready,
        );
        await shoot("reason-2-composer-ready");

        const draft = await createDraft(request, clientId);
        await page.goto(draft.url, { waitUntil: "commit" });
        browserErrors.expectCaptured(/status of 409 \(Conflict\)/u);
        await issue(page);
        const refused = refusal(page, apiCodes.invoiceExemptionReasonMissing);
        await expect(refused).toBeVisible(ready);
        await expect(reason).toHaveValue("", ready);
        await shoot("reason-3-draft-refused", refused);
        await reason.fill(EXEMPTION);
        const save = button(page, texts.common.save);
        await shoot("reason-4-draft-line", save);
        await save.click();
        await expect
          .poll(
            async () => (await draft.read()).lines.at(0)?.exemptionReason,
            ready,
          )
          .toBe(EXEMPTION);
        await expect(save).toHaveCount(0, ready);
        await expectIssued(page, draft.read);
        await shoot("reason-5-issued");
      });

      test("what a draft misses is asked for on the draft", async ({
        page,
        request,
        browserErrors,
      }, testInfo) => {
        const shoot = shooter(page, (name) => testInfo.outputPath(name));
        await setUpBilling(request);
        await createSeller(request);
        const draft = await createDraft(
          request,
          await createClient(request, { billingAddress: CZECH_ADDRESS }),
        );
        const line =
          (await draft.read()).lines.at(0) ??
          panic("The draft bills the approved time");
        expect(
          await apiPatchStatus(request, `${draft.path}/lines/${line.id}`, {
            vatRateBps: 0,
            vatTreatment: "reverse_charge",
          }),
        ).toBe(200);
        expect(
          await apiPatchStatus(request, draft.path, {
            buyerName: null,
            taxableSupplyDate: null,
          }),
        ).toBe(200);

        await page.goto(draft.url, { waitUntil: "commit" });
        browserErrors.expectCaptured(/status of 409 \(Conflict\)/u);
        const dialog = page.getByRole("dialog", {
          name: invoiceComposer.buyer,
          exact: true,
        });
        for (const { shot, message, label, typed } of [
          {
            shot: "name",
            message: apiCodes.invoiceBuyerNameMissing,
            label: texts.common.name,
            typed: CLIENT_NAME,
          },
          {
            shot: "vat-id",
            message: apiCodes.invoiceBuyerVatIdMissing,
            label: texts.common.vatId,
            typed: CLIENT_VAT_ID,
          },
        ]) {
          await issue(page);
          const refused = refusal(page, message);
          await expect(refused).toBeVisible(ready);
          await shoot(`draft-${shot}-1-refused`, refused);
          await button(refused, texts.common.edit).click();
          await expect(field(dialog, label)).toHaveValue("", ready);
          await shoot(`draft-${shot}-2-form`);
          await field(dialog, label).fill(typed);
          await button(dialog, texts.common.save).click();
          await expect(dialog).toBeHidden(ready);
          await expect(refused).toHaveCount(0, ready);
        }

        await issue(page);
        const refused = refusal(page, apiCodes.invoiceTaxableSupplyDateMissing);
        await expect(refused).toBeVisible(ready);
        await shoot("draft-supply-date-1-refused", refused);
        await button(refused, invoices.editInvoice).click();
        const form = page.getByRole("dialog").last();
        await form
          .getByText(invoiceComposer.taxableSupplyDate, { exact: true })
          .locator("..")
          .getByRole("button")
          .click(ready);
        await shoot("draft-supply-date-2-picker");
        await page.locator('[role="gridcell"][aria-current="date"]').click();
        await shoot("draft-supply-date-3-form");
        await button(form, texts.common.save).click();
        await expect(refused).toHaveCount(0, ready);

        await expectIssued(page, draft.read);
        await shoot("draft-issued");
        expect(await draft.read()).toMatchObject({
          buyerName: CLIENT_NAME,
          buyerVatId: CLIENT_VAT_ID,
          taxableSupplyDate:
            Temporal.Now.plainDateISO(BILLING_TIME_ZONE).toString(),
        });
      });

      test("the client's address changes the VAT", async ({
        page,
        request,
        browserErrors,
      }, testInfo) => {
        const shoot = shooter(page, (name) => testInfo.outputPath(name));
        await setUpBilling(request);
        await createSeller(request);
        const clientId = await createClient(request, { vatId: "DE298765432" });
        const draft = await createDraft(request, clientId);
        await apiPost(request, `/contacts/${clientId}`, {
          billingAddress: GERMAN_ADDRESS,
        });

        await page.goto(draft.url, { waitUntil: "commit" });
        browserErrors.expectCaptured(/status of 409 \(Conflict\)/u);
        await issue(page);
        const refused = refusal(page, apiCodes.invoiceClientAddressChangesVat);
        await expect(refused).toBeVisible(ready);
        await shoot("address-vat-1-refused", refused);
        await button(refused, texts.contacts.communication.addAddress).click();
        const dialog = page.getByRole("dialog", {
          name: invoiceComposer.buyer,
          exact: true,
        });
        await expect(
          field(dialog, texts.contacts.fields.billingAddressCity),
        ).toHaveValue(GERMAN_ADDRESS.city, ready);
        await shoot("address-vat-2-form");
        await button(dialog, texts.common.save).click();
        await expect(dialog).toBeHidden(ready);
        await expect(refused).toHaveCount(0, ready);
        await shoot("address-vat-3-new-total");
        expect(await draft.read()).toMatchObject({
          status: "draft",
          buyerCity: GERMAN_ADDRESS.city,
          vatAmount: 0,
        });
        await expectIssued(page, draft.read);
      });
    });
  }
}
