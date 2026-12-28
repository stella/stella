import { panic } from "better-result";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPost, apiPut } from "../helpers/api";
import {
  BILLING_CURRENCY,
  createBilledClient,
  createBilledMatter,
} from "../helpers/billing";
import { e2eEnv } from "../helpers/env";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";

type OrgSettings = ApiOk<"v1/organization-settings", "get">;
type VatRates = ApiOk<"v1/vat-rates", "get">;
type SellerProfiles = ApiOk<"v1/seller-profiles", "get">;
type DocumentTypes = ApiOk<"v1/document-types", "get">;
type WorkspaceDetail = ApiOk<"v1/workspaces/:workspaceId", "get">;
type InvoiceDetail = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;

const SELLER_LEGAL_NAME = "Kralova a spol., advokatni kancelar, s.r.o.";
const DOC_TYPE_OWNER = "Escrow Agreement";
const DOC_TYPE_ADMIN = "Settlement Deed";

test(
  "firm numbering, VAT, seller profile and document types persist across two admins and apply to the next matter and invoice",
  { tag: CORE_WORKFLOW.firmSetup },
  async ({ browser, browserErrors, ownOrganization, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const secondAdminApi = await ownOrganization.addMember("co-admin", "admin");

    await apiPut(
      request,
      "/organization-settings/feature-enrolments/time-billing",
      {},
    );
    await apiPost(request, "/number-series", {
      documentType: "invoice",
      name: "Invoices",
      pattern: "{YYYY}-{SEQ}",
      padding: 4,
    });

    // 1. Matter numbering pattern ({YYYY}-{MM}/{SEQ}).
    await page.goto("/settings/organization/matter-numbering", {
      waitUntil: "commit",
    });
    const patternSelect = page
      .getByRole("combobox", { name: "Pattern" })
      .first();
    await patternSelect.click(ready);
    await page
      .getByRole("option", { name: /Year-Month \/ Sequential/u })
      .click(ready);
    const [settingsSaved] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            "/v1/organization-settings",
        ready,
      ),
      page
        .getByRole("button", { name: "Save changes", exact: true })
        .click(ready),
    ]);
    expect(settingsSaved.ok()).toBe(true);

    expect(
      (await apiGet<OrgSettings>(request, "/organization-settings"))
        .matterNumberPattern,
    ).toBe("{YYYY}-{MM}/{SEQ}");

    // 2. VAT rates preset (Czechia).
    await page.goto("/settings/organization/billing", { waitUntil: "commit" });
    const [vatSaved] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            "/v1/vat-rates/apply-preset",
        ready,
      ),
      page
        .getByRole("button", { name: "Add rates for Czechia", exact: true })
        .click(ready),
    ]);
    expect(vatSaved.ok()).toBe(true);
    expect(
      (await apiGet<VatRates>(request, "/vat-rates")).items.some(
        (rate) => rate.rateBps === 2100,
      ),
    ).toBe(true);

    // 3. Seller profile, on the same page.
    await page
      .getByRole("button", { name: "Add seller profile", exact: true })
      .click(ready);
    const sellerDialog = page.getByRole("dialog");
    await sellerDialog
      .getByRole("textbox", { name: "Legal name", exact: true })
      .fill(SELLER_LEGAL_NAME);
    await sellerDialog
      .getByRole("textbox", { name: "Registration ID", exact: true })
      .fill("27184930");
    await sellerDialog
      .getByRole("textbox", { name: "VAT ID", exact: true })
      .fill("CZ27184930");
    await sellerDialog.getByRole("switch", { name: "VAT payer" }).click(ready);
    await sellerDialog
      .getByRole("textbox", { name: "Register entry", exact: true })
      .fill("C 418203 vedena u Mestskeho soudu v Praze");
    await sellerDialog
      .getByRole("textbox", { name: "Address line 1", exact: true })
      .fill("Narodni 973/41");
    await sellerDialog
      .getByRole("textbox", { name: "City", exact: true })
      .fill("Praha");
    await sellerDialog
      .getByRole("textbox", { name: "Postal code", exact: true })
      .fill("110 00");
    await sellerDialog
      .getByRole("textbox", { name: "Country", exact: true })
      .fill("CZ");
    await sellerDialog
      .getByRole("textbox", { name: "Default currency", exact: true })
      .fill(BILLING_CURRENCY);
    await sellerDialog
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(sellerDialog).toBeHidden(ready);

    let sellerProfileId = "";
    await expect
      .poll(async () => {
        const profiles = await apiGet<SellerProfiles>(
          request,
          "/seller-profiles",
        );
        const created = profiles.items.find(
          (profile) => profile.legalName === SELLER_LEGAL_NAME,
        );
        sellerProfileId = created?.id ?? "";
        return sellerProfileId !== "";
      }, ready)
      .toBe(true);

    // 4. Document types with a second admin adding another type concurrently.
    const adminContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: await secondAdminApi.storageState(),
    });
    const stopWatching = watchColleague(adminContext);
    const adminPage = await adminContext.newPage();
    const detachErrors = browserErrors.trackPage(adminPage);
    try {
      await Promise.all([
        page.goto("/settings/organization/document-types", {
          waitUntil: "commit",
        }),
        adminPage.goto("/settings/organization/document-types", {
          waitUntil: "commit",
        }),
      ]);

      const ownerInput = page.getByRole("textbox", {
        name: "Add a document type (e.g. Employment Agreement)",
        exact: true,
      });
      const adminInput = adminPage.getByRole("textbox", {
        name: "Add a document type (e.g. Employment Agreement)",
        exact: true,
      });
      await ownerInput.fill(DOC_TYPE_OWNER);
      await adminInput.fill(DOC_TYPE_ADMIN);

      await Promise.all([
        page.getByRole("button", { name: "Add", exact: true }).click(ready),
        adminPage
          .getByRole("button", { name: "Add", exact: true })
          .click(ready),
      ]);
      // A saved type empties its input; a reload before that can stop the save.
      await expect(ownerInput).toHaveValue("", ready);
      await expect(adminInput).toHaveValue("", ready);

      await page.reload({ waitUntil: "commit" });
      const typeNameInputs = page.getByRole("textbox", {
        name: "Document type name",
        exact: true,
      });
      await expect(typeNameInputs.first()).toBeVisible(ready);
      await expect
        .poll(
          async () =>
            await typeNameInputs.evaluateAll((elements) =>
              elements.map((element) =>
                element instanceof HTMLInputElement ? element.value : "",
              ),
            ),
          ready,
        )
        .toEqual(expect.arrayContaining([DOC_TYPE_OWNER, DOC_TYPE_ADMIN]));
      const grip = page
        .getByRole("button", { name: /^Reorder document type/u })
        .first();
      await grip.click(ready);
      await expect(
        page.getByRole("menuitem", { name: "Move down" }),
      ).toBeVisible(ready);
      await grip.click(ready);
      await expect(
        page.getByRole("menuitem", { name: "Move down" }),
      ).toBeHidden(ready);
      await expect(grip).toHaveAttribute("aria-expanded", "false", ready);
      await expect
        .poll(async () => {
          const types = await apiGet<DocumentTypes>(request, "/document-types");
          return types.items.map((item) => item.label);
        }, ready)
        .toEqual(expect.arrayContaining([DOC_TYPE_OWNER, DOC_TYPE_ADMIN]));
    } finally {
      stopWatching();
      detachErrors();
      await adminContext.close();
    }

    // 5. Verify the next matter and invoice use the configured numbering, VAT and seller.
    const client = await createBilledClient(request);
    const beforeCreate = Temporal.Now.plainDateISO("UTC");
    const matter = await createBilledMatter(request, {
      label: "corporate-advisory",
      clientId: client.id,
    });
    const afterCreate = Temporal.Now.plainDateISO("UTC");
    const storedMatter = await apiGet<WorkspaceDetail>(
      request,
      `/workspaces/${matter.id}`,
    );
    const validPrefixes = [beforeCreate, afterCreate].map(
      (date) => `${date.year}-${String(date.month).padStart(2, "0")}/`,
    );
    expect(
      validPrefixes.some((prefix) => storedMatter.reference.startsWith(prefix)),
      "next matter reference uses the configured year-month pattern",
    ).toBe(true);
    const today = afterCreate;

    const entry = await apiPut<ApiOk<"v1/time-entries/:workspaceId", "put">>(
      request,
      `/time-entries/${matter.id}`,
      {
        dateWorked: today.toString(),
        timezoneId: "UTC",
        durationMinutes: 60,
        narrative: "Corporate governance advice",
      },
    );
    await apiPost(request, "/time-entries/approve", { ids: [entry.id] });

    const createdInvoice = await apiPut<
      ApiOk<"v1/invoices/:workspaceId", "put">
    >(request, `/invoices/${matter.id}`, {
      invoiceDate: today.toString(),
      timeEntryIds: [entry.id],
      currency: BILLING_CURRENCY,
    });
    const storedInvoice = await apiGet<InvoiceDetail>(
      request,
      `/invoices/${matter.id}/${createdInvoice.id}`,
    );
    expect(storedInvoice.sellerProfileId).toBe(
      sellerProfileId || panic("Missing seller profile id"),
    );
    expect(storedInvoice.netAmount).toBe(360_000);
    expect(storedInvoice.vatAmount).toBe(75_600);
    expect(storedInvoice.totalAmount).toBe(435_600);

    await page.goto(`/workspaces/${matter.id}/invoices/${createdInvoice.id}`, {
      waitUntil: "commit",
    });
    await expect(
      page.getByRole("heading", { name: "Invoice", exact: true }),
    ).toBeVisible(ready);
    await expect(page.getByText("CZK 4,356.00").first()).toBeVisible(ready);
  },
);
