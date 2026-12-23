import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiDeleteStatus, apiGet, apiPost, apiPut } from "../helpers/api";
import {
  BILLING_CURRENCY,
  HOURLY_RATE,
  setUpBilling,
} from "../helpers/billing";
import { e2eEnv } from "../helpers/env";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";

type ContactDetail = ApiOk<"v1/contacts/:contactId", "get">;
type MatterDetail = ApiOk<"v1/workspaces/:workspaceId", "get">;
type InvoiceDetail = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;

const INITIAL_ORG_NAME = "Kamenolom Morava s.r.o.";
const UPDATED_DISPLAY_NAME = "Kamenolom Morava Holding s.r.o.";
const UPDATED_VAT_ID = "CZ27641905";
const UPDATED_REGISTRATION_NUMBER = "27641905";
const MATTER_NAME = "Quarry easement dispute";
const TIME_NARRATIVE = "Drafted easement notice for quarry access";

const editInlineRow = async ({
  page,
  label,
  value,
  contactId,
}: {
  page: Page;
  label: string;
  value: string;
  contactId: string;
}) => {
  const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
  const row = page
    .locator("span", { hasText: new RegExp(`^${label}$`, "u") })
    .first()
    .locator("xpath=..");
  await row.getByRole("button").click(ready);
  const input = row.getByRole("textbox");
  await expect(input).toBeVisible(ready);
  await input.fill(value);
  const [saved] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.replace(/\/$/u, "") ===
          `/v1/contacts/${contactId}`,
      ready,
    ),
    input.press("Enter"),
  ]);
  expect(saved.ok()).toBe(true);
  await expect(row.getByRole("button")).toContainText(value, ready);
};

test(
  "a contact becomes a matter client, keeps concurrent edits onto the next invoice, and refuses deletion while used",
  { tag: CORE_WORKFLOW.contactToMatter },
  async ({ browser, browserErrors, colleague: member, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await setUpBilling(request);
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

    await page.goto("/contacts", { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "New contact", exact: true })
      .click(ready);
    const createDialog = page.getByRole("dialog", { name: "New contact" });
    await createDialog
      .getByRole("button", { name: "Organization", exact: true })
      .click(ready);
    await createDialog
      .getByRole("textbox", { name: "Organization name", exact: true })
      .fill(INITIAL_ORG_NAME);
    const [createdContactResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            "/v1/contacts",
        ready,
      ),
      createDialog
        .getByRole("button", { name: "Save", exact: true })
        .click(ready),
    ]);
    expect(createdContactResponse.ok()).toBe(true);
    await expect(createDialog).toBeHidden(ready);

    const listedContacts = await apiGet<ApiOk<"v1/contacts", "get">>(
      request,
      "/contacts",
    );
    const createdContact =
      listedContacts.items.find(
        (item) => item.displayName === INITIAL_ORG_NAME,
      ) ?? panic("The contact was not saved");
    const contactId = createdContact.id;
    const readContact = async () =>
      await apiGet<ContactDetail>(request, `/contacts/${contactId}`);
    expect((await readContact()).displayName).toBe(INITIAL_ORG_NAME);

    // Assign the contact as client on a new matter from its detail page.
    await page.goto(`/contacts/${contactId}`, { waitUntil: "commit" });
    await expect(
      page.getByRole("heading", { name: INITIAL_ORG_NAME, exact: true }),
    ).toBeVisible(ready);
    await page
      .getByRole("button", { name: "New matter", exact: true })
      .click(ready);
    const matterDialog = page.getByRole("dialog", { name: "New matter" });
    await matterDialog
      .getByRole("textbox", { name: "Matter name", exact: true })
      .fill(MATTER_NAME);
    const [createdMatterResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            "/v1/workspaces",
        ready,
      ),
      matterDialog
        .getByRole("button", { name: "Create new matter", exact: true })
        .click(ready),
    ]);
    expect(createdMatterResponse.ok()).toBe(true);
    await page.waitForURL("**/workspaces/**", ready);
    const matterId =
      /\/workspaces\/([^/?#]+)/u.exec(page.url())?.at(1) ??
      panic("Matter URL missing workspace id");
    const readMatter = async () =>
      await apiGet<MatterDetail>(request, `/workspaces/${matterId}`);
    expect(await readMatter()).toMatchObject({
      name: MATTER_NAME,
      clientId: contactId,
    });

    // Two editors update distinct fields on the same contact; both persist.
    const colleagueContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: await member.api.storageState(),
    });
    const stopWatching = watchColleague(colleagueContext);
    const colleague = await colleagueContext.newPage();
    const detachErrors = browserErrors.trackPage(colleague);
    try {
      await Promise.all([
        page.goto(`/contacts/${contactId}`, { waitUntil: "commit" }),
        colleague.goto(`/contacts/${contactId}`, { waitUntil: "commit" }),
      ]);
      await expect(
        page.getByRole("heading", { name: INITIAL_ORG_NAME, exact: true }),
      ).toBeVisible(ready);
      await expect(
        colleague.getByRole("heading", { name: INITIAL_ORG_NAME, exact: true }),
      ).toBeVisible(ready);

      await editInlineRow({
        page,
        label: "Display name",
        value: UPDATED_DISPLAY_NAME,
        contactId,
      });
      await editInlineRow({
        page,
        label: "VAT ID",
        value: UPDATED_VAT_ID,
        contactId,
      });
      await editInlineRow({
        page: colleague,
        label: "Registration number",
        value: UPDATED_REGISTRATION_NUMBER,
        contactId,
      });

      await page.reload({ waitUntil: "commit" });
      await expect(
        page.getByRole("heading", { name: UPDATED_DISPLAY_NAME, exact: true }),
      ).toBeVisible(ready);
      await expect(page.getByText(UPDATED_VAT_ID, { exact: true })).toBeVisible(
        ready,
      );
      await expect(
        page.getByText(UPDATED_REGISTRATION_NUMBER, { exact: true }),
      ).toBeVisible(ready);
      await expect(
        page.getByRole("main").getByRole("link", {
          name: MATTER_NAME,
          exact: true,
        }),
      ).toBeVisible(ready);

      await colleague.reload({ waitUntil: "commit" });
      await expect(
        colleague.getByRole("heading", {
          name: UPDATED_DISPLAY_NAME,
          exact: true,
        }),
      ).toBeVisible(ready);
      expect(await readContact()).toMatchObject({
        displayName: UPDATED_DISPLAY_NAME,
        vatId: UPDATED_VAT_ID,
        registrationNumber: UPDATED_REGISTRATION_NUMBER,
        clientMatterCount: 1,
      });
    } finally {
      stopWatching();
      detachErrors();
      await colleagueContext.close();
    }

    // The next invoice on that matter snapshots the updated client details.
    const rateTable = await apiPut<ApiOk<"v1/rates/:workspaceId", "put">>(
      request,
      `/rates/${matterId}`,
      { name: "Standard rates", currency: BILLING_CURRENCY, isDefault: true },
    );
    const effectiveFrom = Temporal.Now.plainDateISO("UTC")
      .subtract({ years: 1 })
      .toString();
    await apiPut(request, `/rates/${matterId}/${rateTable.id}/entries`, {
      currency: BILLING_CURRENCY,
      hourlyRate: HOURLY_RATE,
      effectiveFrom,
    });
    const dateWorked = Temporal.Now.plainDateISO("UTC").toString();
    const timeEntry = await apiPut<
      ApiOk<"v1/time-entries/:workspaceId", "put">
    >(request, `/time-entries/${matterId}`, {
      dateWorked,
      timezoneId: "UTC",
      durationMinutes: 60,
      narrative: TIME_NARRATIVE,
    });
    await apiPost(request, "/time-entries/approve", { ids: [timeEntry.id] });

    await page.goto(`/workspaces/${matterId}/invoices/new`, {
      waitUntil: "commit",
    });
    await expect(page.getByText(TIME_NARRATIVE)).toBeVisible(ready);
    await page
      .getByRole("button", { name: "Continue to details" })
      .click(ready);
    await expect(
      page.getByRole("main").getByText(UPDATED_DISPLAY_NAME).first(),
    ).toBeVisible(ready);
    await page.getByRole("button", { name: "Continue to issue" }).click(ready);
    const [createdInvoiceResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            `/v1/invoices/${matterId}`,
        ready,
      ),
      page
        .getByRole("button", { name: "Save as draft", exact: true })
        .click(ready),
    ]);
    expect(createdInvoiceResponse.ok()).toBe(true);

    const listedInvoices = await apiGet<
      ApiOk<"v1/invoices/:workspaceId", "get">
    >(request, `/invoices/${matterId}`);
    expect(listedInvoices.items).toHaveLength(1);
    const invoiceId =
      listedInvoices.items.at(0)?.id ??
      panic("The draft invoice was not saved");
    const savedInvoice = await apiGet<InvoiceDetail>(
      request,
      `/invoices/${matterId}/${invoiceId}`,
    );
    expect(savedInvoice).toMatchObject({
      buyerName: UPDATED_DISPLAY_NAME,
      buyerRegistrationId: UPDATED_REGISTRATION_NUMBER,
      buyerVatId: UPDATED_VAT_ID,
    });

    // Deletion is refused while the contact is still a client on the matter.
    await page.goto(`/contacts/${contactId}`, { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Delete contact", exact: true })
      .click(ready);
    await expect(
      page.getByText(
        "This contact is still assigned as a client on matters. Reassign or delete those matters before deleting the contact.",
      ),
    ).toBeVisible(ready);
    await expect(
      page.getByRole("dialog", { name: "Delete contact" }),
    ).toHaveCount(0);
    const deleteAttempt = await apiDeleteStatus(
      request,
      `/contacts/${contactId}`,
    );
    expect(
      deleteAttempt.status,
      "deleting a contact assigned as matter client must be refused with 409",
    ).toBe(409);
    expect(await readContact()).toMatchObject({
      id: contactId,
      displayName: UPDATED_DISPLAY_NAME,
    });
  },
);
