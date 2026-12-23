import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { panic } from "better-result";
import path from "node:path";

import { Temporal } from "@stll/time";

import { apiGet, apiPost, apiPut } from "../helpers/api";
import {
  BILLING_CURRENCY,
  createBilledMatter,
  setUpBilling,
} from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import { setPresentationPrefs } from "../helpers/presentation-prefs";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const SHOTS_DIR = path.resolve(import.meta.dirname, "../proof-shots");
const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const ADDRESS = {
  line1: "Masarykova 12",
  city: "Brno",
  postalCode: "602 00",
  country: "CZ",
};
const NARRATIVE = "Negotiated the supply agreement";
const REFUSAL = "The client needs a full address: street, city and country.";

const createContact = async (
  request: APIRequestContext,
  contact: Record<string, unknown>,
) => (await apiPut<{ id: string }>(request, "/contacts", contact)).id;

const organization = (name: string) => ({
  type: "organization",
  displayName: name,
  organizationName: name,
});
const person = (firstName: string, lastName: string) => ({
  type: "person",
  displayName: `${firstName} ${lastName}`,
  firstName,
  lastName,
});

const createSeller = async (request: APIRequestContext) => {
  await apiPost(request, "/seller-profiles", {
    legalName: "Hartvich a partneři, advokátní kancelář, s.r.o.",
    registrationId: "14710498",
    vatId: "CZ14710498",
    vatPayer: true,
    registerEntry: "C 371204 vedená u Městského soudu v Praze",
    addressLine1: "Vodičkova 700/30",
    city: "Praha",
    postalCode: "110 00",
    country: "CZ",
    defaultCurrency: BILLING_CURRENCY,
  });
};

/** A client without an address, with approved time to invoice. */
const createUnbilledMatter = async (request: APIRequestContext) => {
  const clientId = await createContact(
    request,
    organization("Zelená louka a.s."),
  );
  const matter = await createBilledMatter(request, {
    label: "supply-agreement",
    clientId,
  });
  const entry = await apiPut<ApiOk<"v1/time-entries/:workspaceId", "put">>(
    request,
    `/time-entries/${matter.id}`,
    {
      dateWorked: Temporal.Now.plainDateISO("UTC")
        .subtract({ days: 3 })
        .toString(),
      timezoneId: "UTC",
      durationMinutes: 90,
      narrative: NARRATIVE,
    },
  );
  await apiPost(request, "/time-entries/approve", { ids: [entry.id] });
  return { clientId, matterId: matter.id };
};

const addressSection = (page: Page) =>
  page.locator("section").filter({
    has: page.getByRole("heading", { name: "Billing address", exact: true }),
  });

const field = (scope: Locator, name: string) =>
  scope.getByRole("textbox", { name, exact: true });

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

    const shoot = async (page: Page, name: string) => {
      await page.evaluate(async () => await document.fonts.ready);
      await page.screenshot({
        animations: "disabled",
        path: path.join(SHOTS_DIR, look, `${name}.png`),
      });
    };
    const useLook = async (page: Page, baseURL: string | undefined) =>
      await setPresentationPrefs({
        context: page.context(),
        url: baseURL ?? panic("The proof requires a web base URL"),
        patch: { theme },
      });

    test("the address on the contact page", async ({
      page,
      request,
      baseURL,
      browserErrors,
    }) => {
      await useLook(page, baseURL);
      const contacts = [
        {
          name: "contact-organization-empty",
          body: organization("Zelená louka a.s."),
          street: "",
        },
        {
          name: "contact-organization-filled",
          body: {
            ...organization("Modrá řeka s.r.o."),
            billingAddress: ADDRESS,
          },
          street: ADDRESS.line1,
        },
        {
          name: "contact-organization-other-address",
          body: {
            ...organization("Tichý les a.s."),
            addresses: [
              {
                type: "office",
                line1: "Květná 7",
                city: "Plzeň",
                postalCode: "301 00",
                country: "CZ",
                isPrimary: true,
              },
            ],
          },
          street: "",
          note: "Until a billing address is entered, invoices use this one: Květná 7, Plzeň, 301 00, CZ",
        },
        {
          name: "contact-person-empty",
          body: person("Alžběta", "Vzorová"),
          street: "",
        },
        {
          name: "contact-person-filled",
          body: { ...person("Matouš", "Příkladný"), billingAddress: ADDRESS },
          street: ADDRESS.line1,
        },
      ];
      const ids: string[] = [];
      for (const { name, body, street, note } of contacts) {
        const id = await createContact(request, body);
        ids.push(id);
        await page.goto(`/contacts/${id}`, { waitUntil: "commit" });
        const line1 = field(addressSection(page), "Street");
        await expect(line1).toHaveValue(street, ready);
        if (note !== undefined) {
          await expect(addressSection(page).getByText(note)).toBeVisible();
        }
        // The page as it opens, then with the address in view.
        await shoot(page, `${name}-top`);
        await field(addressSection(page), "Country").scrollIntoViewIfNeeded();
        await line1.scrollIntoViewIfNeeded();
        await shoot(page, name);
      }

      const [id] = ids;
      await page.goto(`/contacts/${String(id)}`, { waitUntil: "commit" });
      await field(addressSection(page), "Street").fill(ADDRESS.line1, ready);
      await expect(page.getByText(REFUSAL)).toBeVisible(ready);
      const save = addressSection(page).getByRole("button", {
        name: "Save",
        exact: true,
      });
      await save.scrollIntoViewIfNeeded();
      await shoot(page, "contact-organization-partial");

      await field(addressSection(page), "City").fill(ADDRESS.city);
      await field(addressSection(page), "Country").fill(ADDRESS.country);
      const write = (url: URL) =>
        url.pathname.replace(/\/$/u, "") === `/v1/contacts/${String(id)}`;
      await page.route(write, async (route) => {
        if (route.request().method() === "POST") {
          await route.abort("connectionfailed");
          return;
        }
        await route.fallback();
      });
      browserErrors.expectCaptured(/ERR_CONNECTION_FAILED/u);
      await save.click();
      await expect(
        page.locator('[data-slot="toast-title"]').first(),
      ).toBeVisible(ready);
      await expect(field(addressSection(page), "Street")).toHaveValue(
        ADDRESS.line1,
      );
      await save.scrollIntoViewIfNeeded();
      await shoot(page, "contact-organization-save-failed");

      await page.unroute(write);
      await expect(save).toBeEnabled(ready);
      await save.click();
      await expect(save).toBeHidden(ready);
      await shoot(page, "contact-organization-saved");
      await page.reload({ waitUntil: "commit" });
      await expect(field(addressSection(page), "Street")).toHaveValue(
        ADDRESS.line1,
        ready,
      );
    });

    test("the address asked for over the invoice", async ({
      page,
      request,
      baseURL,
    }) => {
      await useLook(page, baseURL);
      await setUpBilling(request);
      await createSeller(request);
      const { clientId, matterId } = await createUnbilledMatter(request);

      await page.goto(`/workspaces/${matterId}/invoices/new`, {
        waitUntil: "commit",
      });
      await expect(page.getByText(NARRATIVE)).toBeVisible(ready);
      await page.getByRole("button", { name: "Continue to details" }).click();
      await page.getByRole("button", { name: "Continue to issue" }).click();
      const issue = page.getByRole("button", {
        name: "Issue invoice",
        exact: true,
      });
      // A hidden description of the button repeats the sentence.
      await expect(
        page.getByRole("listitem").filter({ hasText: REFUSAL }),
      ).toBeVisible(ready);
      await expect(issue).toBeDisabled();
      await shoot(page, "invoice-1-refused");

      await page.getByRole("button", { name: "Add address" }).click();
      const dialog = page.getByRole("dialog", { name: "Billing address" });
      await expect(field(dialog, "Street")).toHaveValue("", ready);
      await shoot(page, "invoice-2-address-empty");

      await field(dialog, "Street").fill(ADDRESS.line1);
      await field(dialog, "City").fill(ADDRESS.city);
      const save = dialog.getByRole("button", { name: "Save", exact: true });
      await save.click();
      await expect(field(dialog, "Country")).toHaveAttribute(
        "aria-invalid",
        "true",
      );
      await shoot(page, "invoice-3-address-partial-refused");
      const stored = async () =>
        await apiGet<ApiOk<"v1/contacts/:contactId", "get">>(
          request,
          `/contacts/${clientId}`,
        );
      expect((await stored()).billingAddress).toBeNull();

      await field(dialog, "Country").fill(ADDRESS.country);
      await field(dialog, "Postal code").fill(ADDRESS.postalCode);
      await shoot(page, "invoice-4-address-filled");
      await save.click();
      await expect(dialog).toBeHidden(ready);
      await expect(issue).toBeEnabled(ready);
      await shoot(page, "invoice-5-ready");

      await issue.click();
      await expect(
        page.getByRole("heading", { name: /^Invoice \S+ issued$/u }),
      ).toBeVisible(ready);
      await shoot(page, "invoice-6-issued");
      await page
        .getByRole("link", { name: "Open invoice", exact: true })
        .click();
      await page.waitForURL(/\/invoices\/(?!new$)[^/]+$/u, ready);
      const invoiceId =
        new URL(page.url()).pathname.split("/").at(-1) ??
        panic("The invoice page has no id in its address");
      const invoice = await apiGet<
        ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">
      >(request, `/invoices/${matterId}/${invoiceId}`);
      expect(invoice).toMatchObject({
        status: "finalized",
        buyerAddressLine1: ADDRESS.line1,
        buyerCity: ADDRESS.city,
        buyerCountry: ADDRESS.country,
      });
      await expect(
        page.getByRole("heading", { name: String(invoice.invoiceNumber) }),
      ).toBeVisible(ready);
      await shoot(page, "invoice-7-open");
      expect((await stored()).billingAddress).toEqual(ADDRESS);
    });
  });
}
