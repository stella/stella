import type { Download, Page } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";

import { ZipArchive } from "@stll/docx-core/zip";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPut } from "../helpers/api";
import {
  BILLING_CURRENCY,
  createApprovedTime,
  createBilledClient,
  createBilledMatter,
  createSeller,
  createSentInvoice,
  setUpBilling,
} from "../helpers/billing";
import {
  printedText,
  readIsdoc,
  readLedes,
  withoutSpaces,
} from "../helpers/invoice-files";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { readDownload } from "./evidence";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;

// 1.5 and 0.5 hours at 3,600.00, with 21 % VAT.
const HEARING = "Prepared the witness for the hearing";
const LETTER = "Wrote to the opposing counsel";
const NET = "7200.00";
const VAT = "1512.00";
const TOTAL = "8712.00";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const savedBytes = async (download: Download) =>
  await readFile(await download.path());

/** The file one click saves. */
const saveFile = async (page: Page, click: () => Promise<void>) => {
  const [download] = await Promise.all([
    page.waitForEvent("download", ready),
    click(),
  ]);
  expect(await download.failure()).toBeNull();
  return download;
};

test(
  "an issued invoice leaves as a PDF, two e-billing files and a monthly archive that state the same",
  { tag: CORE_WORKFLOW.invoiceExport },
  async ({ page, request }) => {
    await setUpBilling(request);
    const seller = await createSeller(request);
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "boundary-dispute",
      clientId: client.id,
    });
    const hearing = await createApprovedTime(request, matter.id, {
      narrative: HEARING,
      durationMinutes: 90,
    });
    const letter = await createApprovedTime(request, matter.id, {
      narrative: LETTER,
      durationMinutes: 30,
    });
    const { id, invoiceDate } = await createSentInvoice(request, matter.id, [
      hearing.id,
      letter.id,
    ]);
    const number = `${invoiceDate.slice(0, 4)}-0001`;
    // A draft belongs in no month.
    const unissued = await createApprovedTime(request, matter.id, {
      narrative: "Reviewed the survey",
      durationMinutes: 60,
    });
    await apiPut(request, `/invoices/${matter.id}`, {
      invoiceDate,
      currency: BILLING_CURRENCY,
      timeEntryIds: [unissued.id],
    });
    const read = async () =>
      await apiGet<Invoice>(request, `/invoices/${matter.id}/${id}`);
    const before = await read();
    expect(before.invoiceNumber).toBe(number);

    // Exports wait here until the test lets them go.
    const exports: string[] = [];
    let turn = Promise.withResolvers<null>();
    await page.route(
      (url) =>
        [
          `/v1/invoices/${matter.id}/${id}/pdf`,
          `/v1/invoices/${matter.id}/export`,
        ].includes(url.pathname.replace(/\/$/u, "")),
      async (route) => {
        if (route.request().method() === "POST") {
          exports.push(new URL(route.request().url()).pathname);
          await turn.promise;
        }
        await route.fallback();
      },
    );
    const downloads: Download[] = [];
    page.on("download", (download) => downloads.push(download));

    await page.goto(`/workspaces/${matter.id}/invoices/${id}`, {
      waitUntil: "commit",
    });
    const pdfButton = page.getByRole("button", {
      name: "Download PDF",
      exact: true,
    });
    const pdf = await saveFile(page, async () => {
      await pdfButton.click(ready);
      await expect.poll(() => exports.length, ready).toBe(1);
      // A second click while the file is prepared starts nothing.
      await expect(pdfButton).toBeDisabled();
      await pdfButton.click({ force: true });
      turn.resolve(null);
    });
    expect(pdf.suggestedFilename()).toBe(`invoice-${number}.pdf`);
    const printed = printedText(await savedBytes(pdf));
    for (const stated of [
      number,
      seller.legalName,
      client.displayName,
      HEARING,
      LETTER,
    ]) {
      expect(printed).toContain(withoutSpaces(stated));
    }
    // Separators follow the invoice's language, the digits do not.
    const digits = printed.replaceAll(/[.,\u202F\u00A0]/gu, "");
    for (const amount of [NET, VAT, TOTAL]) {
      expect(digits).toContain(amount.replace(".", ""));
    }

    const exportButton = page.getByRole("button", { name: /Export$/u });
    const menu = page.getByRole("menu");
    turn = Promise.withResolvers<null>();
    const ledes = await saveFile(page, async () => {
      await exportButton.click(ready);
      await page
        .getByRole("menuitem", { name: "LEDES 1998B", exact: true })
        .click(ready);
      await expect.poll(() => exports.length, ready).toBe(2);
      await expect(exportButton).toBeDisabled();
      await exportButton.click({ force: true });
      await expect(menu).toHaveCount(0);
      turn.resolve(null);
    });
    // The link the browser followed gives anyone else the same file.
    const ledesBytes = await readDownload(
      async () => await request.get(ledes.url()),
    );
    expect(ledesBytes.equals(await savedBytes(ledes))).toBe(true);
    const compactDate = (date: string) => date.replaceAll("-", "");
    const invoiceFields = {
      INVOICE_NUMBER: number,
      INVOICE_DATE: compactDate(invoiceDate),
      INVOICE_TOTAL: NET,
      LINE_ITEM_DATE: compactDate(hearing.dateWorked),
      LINE_ITEM_UNIT_COST: "3600.00",
      "EXP/FEE/INV_ADJ_TYPE": "F",
    };
    const ledesLines = readLedes(ledesBytes);
    expect(ledesLines, "LEDES holds every line of the invoice").toHaveLength(2);
    expect(
      ledesLines.find((line) => line["LINE_ITEM_DESCRIPTION"] === HEARING),
      "LEDES states the invoice without VAT",
    ).toMatchObject({
      ...invoiceFields,
      LINE_ITEM_NUMBER_OF_UNITS: "1.5",
      LINE_ITEM_TOTAL: "5400.00",
    });
    expect(
      ledesLines.find((line) => line["LINE_ITEM_DESCRIPTION"] === LETTER),
    ).toMatchObject({
      ...invoiceFields,
      LINE_ITEM_NUMBER_OF_UNITS: "0.5",
      LINE_ITEM_TOTAL: "1800.00",
    });

    await expect(exportButton).toBeEnabled(ready);
    const isdoc = await saveFile(page, async () => {
      await exportButton.click(ready);
      await page
        .getByRole("menuitem", { name: /^ISDOC e-invoice/u })
        .click(ready);
    });
    const isdocBytes = await readDownload(
      async () => await request.get(isdoc.url()),
    );
    expect(isdocBytes.equals(await savedBytes(isdoc))).toBe(true);
    const isdocInvoice = readIsdoc(isdocBytes);
    expect({
      ...isdocInvoice,
      lines: isdocInvoice.lines.toSorted((left, right) =>
        left.description.localeCompare(right.description, "en"),
      ),
    }).toEqual({
      number,
      issueDate: invoiceDate,
      net: NET,
      vat: VAT,
      total: TOTAL,
      payable: TOTAL,
      lines: [
        {
          description: HEARING,
          quantity: "1.5",
          net: "5400.00",
          vat: "1134.00",
        },
        {
          description: LETTER,
          quantity: "0.5",
          net: "1800.00",
          vat: "378.00",
        },
      ],
    });

    await page.goto(`/workspaces/${matter.id}/invoices`, {
      waitUntil: "commit",
    });
    await exportButton.click(ready);
    await page
      .getByRole("menuitem", { name: "Monthly accountant export", exact: true })
      .click(ready);
    const report = page.getByRole("dialog", {
      name: "Monthly accountant export",
    });
    // The report opens on last month, which holds the invoice.
    const monthly = await saveFile(
      page,
      async () =>
        await report
          .getByRole("button", { name: "Download ZIP", exact: true })
          .click(ready),
    );
    const archive = await ZipArchive.read(
      await readDownload(async () => await request.get(monthly.url())),
    );
    const paths = archive.paths();
    const only = (suffix: string) => {
      const [found, ...others] = paths.filter((path) => path.endsWith(suffix));
      return found === undefined || others.length > 0
        ? panic(`The archive does not hold one ${suffix}`)
        : (archive.entry(found) ?? panic(`${found} cannot be read`));
    };
    const rows = async (suffix: string) => {
      const [, ...records] = (await only(suffix).text())
        .trimEnd()
        .split("\r\n");
      return records;
    };
    expect(paths.filter((path) => path.endsWith(".pdf"))).toHaveLength(1);
    expect(printedText(await only(`/1-${number}.pdf`).bytes())).toContain(
      number,
    );
    const documents = await rows("/documents.csv");
    expect(documents).toHaveLength(1);
    expect(documents.at(0)).toMatch(
      new RegExp(
        `^1-${number}\\.pdf,${number},invoice,${invoiceDate},[^,]*,${BILLING_CURRENCY},${TOTAL},${VAT},${TOTAL}$`,
        "u",
      ),
    );
    expect(await rows("/vat.csv")).toEqual([
      expect.stringMatching(
        new RegExp(`^2100,[^,]+,${BILLING_CURRENCY},${NET},${VAT}$`, "u"),
      ),
    ]);
    expect(await rows("/payments.csv")).toEqual([]);

    // One file per export, and the invoice is as it was.
    expect(exports).toHaveLength(3);
    expect(downloads).toHaveLength(4);
    expect(await read()).toEqual(before);
  },
);
