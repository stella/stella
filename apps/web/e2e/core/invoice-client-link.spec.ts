import type { APIRequestContext, Page } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { INTERNAL_UI_TRANSPORT_ROUTES } from "@stll/api-contract/internal-ui-transport";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import {
  BILLING_CURRENCY,
  createApprovedTime,
  createBilledClient,
  createBilledMatter,
  createIssuedInvoice,
  createSeller,
  enrolInBilling,
  setUpBilling,
} from "../helpers/billing";
import { e2eEnv } from "../helpers/env";
import { printedText, withoutSpaces } from "../helpers/invoice-files";
import { readEmailsTo } from "../helpers/mail-catcher";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;
type Sends = ApiOk<"v1/invoices/:workspaceId/:invoiceId/sends", "get">;
type Sellers = ApiOk<"v1/seller-profiles", "get">;

// 1.5 hours at 3,600.00, 21 % VAT on it, and both together, as a Czech
// seller's invoice writes them.
const NET = "5 400,00 Kč";
const VAT = "1 134,00 Kč";
const TOTAL = "6 534,00 Kč";
const STORED_AMOUNTS = {
  currency: BILLING_CURRENCY,
  netAmount: 540_000,
  vatAmount: 113_400,
  totalAmount: 653_400,
};
const NOTE = "The hearing is covered in full.";
const LINK_PATHS = {
  view: INTERNAL_UI_TRANSPORT_ROUTES.invoiceLinkView.path,
  download: INTERNAL_UI_TRANSPORT_ROUTES.invoiceLinkDownload.path,
};

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

/**
 * Invoice links are granted to the seeded organization alone, and what is sent
 * stays on record there. So only the first run sets billing up, and each works
 * in a new matter for a new client.
 */
const ensureBilling = async (request: APIRequestContext) => {
  await enrolInBilling(request);
  const sellers = async () =>
    (await apiGet<Sellers>(request, "/seller-profiles")).items;
  if ((await sellers()).length === 0) {
    await setUpBilling(request);
    await createSeller(request);
  }
  expect(
    (await sellers()).find(({ isDefault }) => isDefault),
    "the shared organization invoices as a Czech VAT payer",
  ).toMatchObject({
    country: "CZ",
    vatPayer: true,
    defaultCurrency: BILLING_CURRENCY,
  });
};

/** Each fact the public page states, by its label. */
const statedFacts = async (page: Page) => {
  // The inner text of a label follows its styling, which capitalizes it.
  const labels = await page.getByRole("term").allTextContents();
  const values = await page.getByRole("definition").allInnerTexts();
  expect(values).toHaveLength(labels.length);
  return Object.fromEntries(
    labels.map((label, index) => [
      label,
      // Amounts are written with no-break spaces.
      (values[index] ?? "").replaceAll(/\s+/gu, " ").trim(),
    ]),
  );
};

test(
  "a client opens an emailed invoice link signed out until it is revoked",
  { tag: CORE_WORKFLOW.invoiceClientLink },
  async ({ browser, browserErrors, page, request }) => {
    await ensureBilling(request);
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "supply-dispute",
      clientId: client.id,
    });
    const entry = await createApprovedTime(request, matter.id, {
      narrative: "Represented the client at the hearing",
      durationMinutes: 90,
    });
    const { id } = await createIssuedInvoice(request, matter.id, [entry.id]);
    const invoicePath = `/invoices/${matter.id}/${id}`;
    const issued = await apiGet<Invoice>(request, invoicePath);
    expect(issued).toMatchObject({ status: "finalized", ...STORED_AMOUNTS });
    const number = issued.invoiceNumber ?? panic("The invoice has no number");
    const readSends = async () =>
      (await apiGet<Sends>(request, `${invoicePath}/sends`)).items;
    expect(await readSends()).toEqual([]);

    // Nobody else ever receives mail at this address.
    const address = `accounts-${randomUUID()}@zelena-louka.example`;
    await page.goto(`/workspaces/${matter.id}/invoices/${id}`, {
      waitUntil: "commit",
    });
    await page.getByRole("button", { name: "Send", exact: true }).click(ready);
    const form = page.getByRole("dialog", { name: `Send invoice ${number}` });
    await form.getByRole("textbox", { name: "Send to" }).fill(address, ready);
    await form.getByRole("textbox", { name: "Message (optional)" }).fill(NOTE);
    await form.getByRole("button", { name: "Send", exact: true }).click(ready);
    await expect(form).toBeHidden(ready);
    await expect(page.getByText("Link active", { exact: true })).toBeVisible(
      ready,
    );
    await expect(
      page.getByText("Not opened yet", { exact: true }),
    ).toBeVisible();
    const sent = await readSends();
    expect(sent).toHaveLength(1);
    expect(sent.at(0)).toMatchObject({
      recipients: [address],
      failedRecipients: [],
      message: NOTE,
      linkStatus: "active",
      firstViewedAt: null,
    });

    await expect
      .poll(async () => (await readEmailsTo(request, address)).length, ready)
      .toBe(1);
    const [email = panic("The email is gone")] = await readEmailsTo(
      request,
      address,
    );
    expect(email.Subject).toContain(number);
    expect(email.Text).toContain(NOTE);
    expect(email.Attachments).toEqual([]);
    const link = new URL(
      /https?:\/\/\S+\/invoice-link#[0-9a-f]{64}/u.exec(email.Text)?.at(0) ??
        panic("The email carries no invoice link"),
    );
    expect(link.origin).toBe(e2eEnv.webOrigin);

    const recipientContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: { cookies: [], origins: [] },
    });
    const stopWatching = watchColleague(recipientContext);
    const recipient = await recipientContext.newPage();
    const late = await recipientContext.newPage();
    const detachErrors = [recipient, late].map((opened) =>
      browserErrors.trackPage(opened),
    );
    try {
      await recipient.goto(link.href, { waitUntil: "commit" });
      const download = recipient.getByRole("button", {
        name: "Download PDF",
        exact: true,
      });
      await expect(download).toBeVisible(ready);
      await expect(
        recipient.getByText(number, { exact: false }).first(),
      ).toBeVisible();
      await expect(
        recipient.getByText(client.displayName, { exact: true }),
      ).toBeVisible();
      expect(
        await statedFacts(recipient),
        "the client sees net, VAT and total",
      ).toMatchObject({
        Základ: NET,
        DPH: VAT,
        Celkem: TOTAL,
      });
      const saved: string[] = [];
      recipient.on("download", (file) => saved.push(file.suggestedFilename()));
      const [file] = await Promise.all([
        recipient.waitForEvent("download", ready),
        download.click(),
      ]);
      expect(file.suggestedFilename()).toBe(`invoice-${number}.pdf`);
      const printed = printedText(await readFile(await file.path()));
      expect(printed).toContain(number);
      for (const amount of [NET, VAT, TOTAL]) {
        expect(printed).toContain(withoutSpaces(amount));
      }

      await page.reload({ waitUntil: "commit" });
      await expect(page.getByText(/^Opened /u)).toBeVisible(ready);
      const [opened = panic("The send is gone")] = await readSends();
      expect(opened).toMatchObject({ linkStatus: "active" });
      expect(opened.firstViewedAt).not.toBeNull();
      const askWithLink = async (path: keyof typeof LINK_PATHS) =>
        await recipientContext.request.post(
          `${E2E_API_ORIGIN}${LINK_PATHS[path]}`,
          {
            data: {
              token: link.hash.slice(1),
              ...(path === "download" ? { file: "pdf" } : {}),
            },
            headers: { origin: e2eEnv.webOrigin },
          },
        );
      for (const path of ["view", "download"] as const) {
        const answered = await askWithLink(path);
        expect(answered.status(), `${path} before revoking`).toBe(200);
      }

      // The client opens the link again; it waits here while the firm revokes.
      const reached = Promise.withResolvers<null>();
      const revoked = Promise.withResolvers<null>();
      await late.route(
        (url) => url.pathname.replace(/\/$/u, "") === LINK_PATHS.view,
        async (route) => {
          if (route.request().method() === "POST") {
            reached.resolve(null);
            await revoked.promise;
          }
          await route.fallback();
        },
      );
      await late.goto(link.href, { waitUntil: "commit" });
      await reached.promise;
      await page
        .getByRole("button", { name: "Revoke link", exact: true })
        .click(ready);
      const [answer] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname.replace(/\/$/u, "") ===
              `/v1${invoicePath}/sends/${opened.id}/revoke`,
          ready,
        ),
        page
          .getByRole("alertdialog", { name: "Revoke this link?" })
          .getByRole("button", { name: "Revoke link", exact: true })
          .click(ready),
      ]);
      expect(answer.ok(), "an opened link can still be revoked").toBe(true);
      revoked.resolve(null);
      const dead = (visitor: Page) =>
        visitor.getByText("This link is no longer available", { exact: true });
      await expect(dead(late)).toBeVisible(ready);
      await expect(late.getByText(client.displayName)).toHaveCount(0);

      // The page that was open before keeps no way to the file.
      await download.click();
      await expect(
        recipient
          .locator('[data-slot="toast-title"]')
          .filter({ hasText: "The file could not be downloaded" }),
      ).toBeVisible(ready);
      expect(saved).toHaveLength(1);
      await recipient.reload({ waitUntil: "commit" });
      await expect(dead(recipient)).toBeVisible(ready);
      for (const path of ["view", "download"] as const) {
        const refused = await askWithLink(path);
        expect(refused.status(), await refused.text()).toBe(404);
      }

      await page.reload({ waitUntil: "commit" });
      await expect(page.getByText("Link revoked", { exact: true })).toBeVisible(
        ready,
      );
      await expect(
        page.getByRole("button", { name: "Revoke link", exact: true }),
      ).toHaveCount(0);
      const remaining = await readSends();
      expect(remaining).toHaveLength(1);
      expect(remaining.at(0)).toMatchObject({
        id: opened.id,
        linkStatus: "revoked",
        firstViewedAt: opened.firstViewedAt,
      });
      // Revoking the link leaves the invoice itself as it was sent.
      expect(await apiGet<Invoice>(request, invoicePath)).toMatchObject({
        status: "sent",
        invoiceNumber: number,
        ...STORED_AMOUNTS,
      });
      expect(await readEmailsTo(request, address)).toHaveLength(1);
    } finally {
      stopWatching();
      for (const detach of detachErrors) {
        detach();
      }
      await recipientContext.close();
    }
  },
);
