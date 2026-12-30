import { describe, expect, test } from "bun:test";

import { E_INVOICE_PREVIEW_MAX_LINES } from "@stll/invoicing/e-invoice-nodes";

import { DOCUMENT_ARCHIVE_MAX_BYTES } from "@/api/lib/files/archive-preview-protocol";
import {
  E_INVOICE_PREVIEW_MAX_JSON_BYTES,
  readEInvoiceFile,
} from "@/api/lib/files/e-invoice-document";
import { eInvoiceDocumentText } from "@/api/lib/files/e-invoice-text";
import { listEInvoiceParts } from "@/api/lib/files/e-invoice-worker";
import {
  classifyXmlDocument,
  type XmlDocumentClass,
} from "@/api/lib/files/xml-document-class";
import { parseStandaloneXml } from "@/api/lib/files/xml-document-package";
import {
  ciiXml,
  fatturaPaXml,
  isdocXml,
  isdocxPackage,
  plainXml,
  SAMPLE_ATTACHMENT_TEXT,
  ublXml,
  xadesSignatureXml,
  xmlBytes,
} from "@/api/tests/fixtures/e-invoice";

const read = async (bytes: Uint8Array) => {
  const document = (await readEInvoiceFile(bytes)).unwrap();
  if (document === null) {
    throw new Error("Expected an invoice");
  }
  return document;
};

/** The preview as it leaves the reader, its attachments listed as parts. */
const listed = async (document: Awaited<ReturnType<typeof read>>) =>
  (await listEInvoiceParts(document)).unwrap();

const attachmentText = (
  document: Awaited<ReturnType<typeof read>>,
  index: number,
) =>
  new TextDecoder().decode(
    document.attachments[index]?.read().unwrap() ?? new Uint8Array(),
  );

describe("XML document routing", () => {
  test.each<[string, string, XmlDocumentClass | null]>([
    ["an XAdES signature", xadesSignatureXml(), "xmlSignature"],
    ["a FatturaPA invoice", fatturaPaXml(), "fatturaPA"],
    [
      "an enveloped-signed FatturaPA invoice",
      fatturaPaXml({ signed: true }),
      "fatturaPA",
    ],
    ["an ISDOC invoice", isdocXml(), "isdoc"],
    ["a UBL invoice", ublXml(), "ubl"],
    ["a UBL credit note", ublXml("CreditNote"), "ubl"],
    ["a CII invoice", ciiXml(), "cii"],
    ["plain XML", plainXml(), null],
  ])("routes %s by its root namespace", (_, xml, expected) => {
    const root = parseStandaloneXml(
      xmlBytes(xml),
      DOCUMENT_ARCHIVE_MAX_BYTES,
    ).unwrap();
    expect(classifyXmlDocument(root)).toBe(expected);
  });

  test("an unqualified root named like an invoice stays plain XML", () => {
    const root = parseStandaloneXml(
      xmlBytes("<Invoice><ID>1</ID></Invoice>"),
      DOCUMENT_ARCHIVE_MAX_BYTES,
    ).unwrap();
    expect(classifyXmlDocument(root)).toBeNull();
  });

  test.each([
    ["an XAdES signature", xadesSignatureXml()],
    ["plain XML", plainXml()],
  ])("never reads %s as an invoice", async (_, xml) => {
    expect((await readEInvoiceFile(xmlBytes(xml))).unwrap()).toBeNull();
  });

  test("refuses malformed XML and document type declarations", async () => {
    expect((await readEInvoiceFile(xmlBytes("<Invoice"))).isErr()).toBe(true);
    const withDoctype =
      '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>';
    expect((await readEInvoiceFile(xmlBytes(withDoctype))).isErr()).toBe(true);
  });
});

describe("structured invoice payment dates", () => {
  test.each<[string, string | null]>([
    ["2026-03-16", "2026-03-16"],
    ["2026-04-16", null],
    ["", null],
    ["2026-02-30", null],
  ])(
    "ISDOC shares a date only when each payment agrees (%s)",
    async (date, expected) => {
      const payment = `<Payment><PaidAmount>10.00</PaidAmount><Details><PaymentDueDate>${date}</PaymentDueDate></Details></Payment>`;
      const documents = await Promise.all(
        [
          isdocXml().replace(
            "<PaymentMeans>",
            () => `<PaymentMeans>${payment}`,
          ),
          isdocXml().replace(
            "</PaymentMeans>",
            () => `${payment}</PaymentMeans>`,
          ),
        ].map(async (xml) => await read(xmlBytes(xml))),
      );
      for (const { preview } of documents) {
        const invoice = preview.invoices.at(0);
        expect(invoice?.dueDate).toBe(expected);
        expect(invoice?.payments).toHaveLength(2);
        expect(
          invoice?.payments.find(({ amount }) => amount === "7260.00")?.dueDate,
        ).toBe("2026-03-16");
      }
    },
  );

  test("ISDOC instalments ignore extension fields beside a stated payment date", async () => {
    const xml = isdocXml()
      .replace(
        "<LocalCurrencyCode>",
        '<ext:LocalCurrencyCode xmlns:ext="urn:example:terms">EUR</ext:LocalCurrencyCode><LocalCurrencyCode>',
      )
      .replace(
        "<Payment>",
        `<Payment xmlns:ext="urn:example:terms">
        <ext:PaymentMeansCode>99</ext:PaymentMeansCode>
        <ext:PaidAmount>999.00</ext:PaidAmount>`,
      )
      .replace(
        "<Details>",
        `<Details>
        <ext:PaymentDueDate>2026-03-01</ext:PaymentDueDate>
        <ext:ID>other-account</ext:ID><ext:BankCode>9999</ext:BankCode>
        <ext:IBAN>other-iban</ext:IBAN><ext:BIC>other-bic</ext:BIC>
        <ext:VariableSymbol>999999</ext:VariableSymbol>`,
      );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)).toMatchObject({
      dueDate: "2026-03-16",
      payments: [
        {
          dueDate: "2026-03-16",
          meansCode: "42",
          amount: "7260.00",
          reference: "20260042",
          iban: "CZ0000000000000000000001",
          bic: "EXAMCZPP",
          accountNumber: "000000-0000000001",
          bankCode: "0000",
        },
      ],
    });
    const text = eInvoiceDocumentText(preview);
    expect(text).toContain(
      "Payment: means 42; due 2026-03-16; amount 7260.00 CZK",
    );
    expect(text).toContain(
      "account 000000-0000000001/0000; reference 20260042",
    );
    expect(text).not.toContain("other-iban");
  });

  test("ISDOC instalments keep amounts without a currency label when the code repeats", async () => {
    const xml = isdocXml().replace(
      "<LocalCurrencyCode>",
      "<LocalCurrencyCode>EUR</LocalCurrencyCode><LocalCurrencyCode>",
    );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)).toMatchObject({
      currency: null,
      payments: [{ dueDate: "2026-03-16", amount: "7260.00" }],
      totals: { payableAmount: "7260.00" },
    });
    const text = eInvoiceDocumentText(preview);
    expect(text).toContain(
      "Payment: means 42; due 2026-03-16; amount 7260.00;",
    );
    expect(text).not.toContain("EUR");
    expect(text).not.toContain("CZK");
  });

  test("ISDOC instalments withhold ambiguous payment fields independently of the dates", async () => {
    const xml = isdocXml()
      .replace("<Payment>", "<Payment><PaidAmount>10.00</PaidAmount>")
      .replace(
        "</Details>",
        "<ID/><VariableSymbol>17</VariableSymbol></Details>",
      )
      .replace(
        "</PaymentMeans>",
        `
        <Payment>
          <PaidAmount>10.00</PaidAmount>
          <Details>
            <PaymentDueDate>2026-04-16</PaymentDueDate>
            <PaymentDueDate>2026-03-16</PaymentDueDate>
            <IBAN>partial<Part>account</Part></IBAN>
            <VariableSymbol>000012</VariableSymbol>
          </Details>
        </Payment>
      </PaymentMeans>`,
      );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)).toMatchObject({
      dueDate: null,
      payments: [
        {
          dueDate: "2026-03-16",
          amount: null,
          accountNumber: null,
          bankCode: "0000",
          reference: null,
        },
        { dueDate: null, amount: "10.00", iban: null, reference: "000012" },
      ],
    });
    const payments = eInvoiceDocumentText(preview)
      .split("\n")
      .filter((line) => line.startsWith("Payment:"));
    expect(payments).toEqual([
      "Payment: means 42; due 2026-03-16; IBAN CZ0000000000000000000001; BIC EXAMCZPP",
      "Payment: amount 10.00 CZK; reference 000012",
    ]);
  });

  test("Italian instalments stay beside their amounts and within their invoice", async () => {
    const xml = fatturaPaXml({ bodies: 2 }).replace(
      "</DatiPagamento>",
      `
      <DettaglioPagamento>
        <DataScadenzaPagamento>2026-06-10</DataScadenzaPagamento>
        <ImportoPagamento>50.00</ImportoPagamento>
      </DettaglioPagamento></DatiPagamento>`,
    );
    const { preview } = await read(xmlBytes(xml));
    expect(preview.invoices).toMatchObject([
      {
        dueDate: null,
        payments: [
          { dueDate: "2026-05-10", amount: "1220.00" },
          { dueDate: "2026-06-10", amount: "50.00" },
        ],
      },
      { dueDate: "2026-05-10" },
    ]);
  });

  test("a stated UBL invoice date takes precedence over separate payment dates", async () => {
    const xml = ublXml().replace(
      "</cac:PaymentMeans>",
      `
      <cbc:PaymentDueDate>2026-05-18</cbc:PaymentDueDate></cac:PaymentMeans>
      <cac:PaymentMeans><cbc:PaymentDueDate>2026-05-20</cbc:PaymentDueDate></cac:PaymentMeans>`,
    );
    const header = "<cbc:DueDate>2026-06-03</cbc:DueDate>";
    await Promise.all(
      [header, "", header + header].map(async (value) => {
        const { preview } = await read(
          xmlBytes(xml.replace(header, () => value)),
        );
        expect(preview.invoices.at(0)).toMatchObject({
          dueDate: value === header ? "2026-06-03" : null,
          payments: [{ dueDate: "2026-05-18" }, { dueDate: "2026-05-20" }],
        });
      }),
    );
  });

  test.each(["", "20260230", "2026-07-07"])(
    "a missing or malformed CII term (%s) keeps the valid date separate",
    async (day) => {
      const xml = ciiXml().replace(
        "</ram:SpecifiedTradePaymentTerms>",
        () => `
      </ram:SpecifiedTradePaymentTerms>
      <ram:SpecifiedTradePaymentTerms>
        <ram:DueDateDateTime><udt:DateTimeString format="102">${day}</udt:DateTimeString></ram:DueDateDateTime>
      </ram:SpecifiedTradePaymentTerms>`,
      );
      const { preview } = await read(xmlBytes(xml));
      expect(preview.invoices.at(0)).toMatchObject({
        dueDate: null,
        paymentTermDates: ["2026-07-07"],
        payments: [{ dueDate: null }],
      });
    },
  );

  test("CII retains a payment reference without inventing a payment method", async () => {
    const xml = ciiXml({ paymentMeans: "" }).replace(
      "<rsm:SupplyChainTradeTransaction>",
      '<ext:SupplyChainTradeTransaction xmlns:ext="urn:example:terms"/><rsm:SupplyChainTradeTransaction>',
    );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)).toMatchObject({
      number: "CII-0099",
      settlementReference: "000789",
      payments: [],
    });
    const text = eInvoiceDocumentText(preview);
    expect(text).toContain("Payment reference: 000789");
    expect(text).not.toContain("Payment:");
  });

  test("CII shows one settlement reference across multiple payment accounts", async () => {
    const xml = ciiXml({
      paymentMeans: `
        <ram:SpecifiedTradeSettlementPaymentMeans>
          <ext:PayeePartyCreditorFinancialAccount xmlns:ext="urn:example:terms"><ram:ProprietaryID>other</ram:ProprietaryID></ext:PayeePartyCreditorFinancialAccount>
          <ram:PayeePartyCreditorFinancialAccount><ram:ProprietaryID>001</ram:ProprietaryID></ram:PayeePartyCreditorFinancialAccount>
        </ram:SpecifiedTradeSettlementPaymentMeans>
        <ram:SpecifiedTradeSettlementPaymentMeans>
          <ram:PayeePartyCreditorFinancialAccount><ram:ProprietaryID>002</ram:ProprietaryID></ram:PayeePartyCreditorFinancialAccount>
          <ram:PayeeSpecifiedCreditorFinancialInstitution><ram:BICID>first</ram:BICID><ram:BICID>second</ram:BICID></ram:PayeeSpecifiedCreditorFinancialInstitution>
        </ram:SpecifiedTradeSettlementPaymentMeans>`,
    }).replace(
      "<ram:PaymentReference>",
      '<ext:PaymentReference xmlns:ext="urn:example:terms">other</ext:PaymentReference><ram:PaymentReference>',
    );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)).toMatchObject({
      settlementReference: "000789",
      payments: [
        { accountNumber: "001", reference: null },
        { accountNumber: "002", bic: null, reference: null },
      ],
    });
    const text = eInvoiceDocumentText(preview);
    expect(text.match(/000789/gu)).toHaveLength(1);
    expect(text).not.toContain("Payment reference: other");
  });

  test.each([
    "rsm:SupplyChainTradeTransaction",
    "ram:ApplicableHeaderTradeSettlement",
  ])("CII does not choose the first of two %s elements", async (element) => {
    const close = `</${element}>`;
    const xml = ciiXml().replace(close, () => `${close}<${element}/>`);
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)).toMatchObject({
      number: "CII-0099",
      settlementReference: null,
      dueDate: null,
      payments: [],
    });
    expect(eInvoiceDocumentText(preview)).not.toContain("000789");
  });

  test("CII withholds conflicting references and keeps independent account details", async () => {
    const xml = ciiXml().replace(
      "<ram:PaymentReference>",
      "<ram:PaymentReference>004321</ram:PaymentReference><ram:PaymentReference>",
    );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)).toMatchObject({
      settlementReference: null,
      payments: [{ iban: "FR0000000000000000000000001", reference: null }],
    });
    const text = eInvoiceDocumentText(preview);
    expect(text).not.toContain("000789");
    expect(text).not.toContain("004321");
  });

  test("CII terms with different dates do not assign a deadline to a bank account", async () => {
    const xml = ciiXml().replace(
      "</ram:SpecifiedTradePaymentTerms>",
      `
    </ram:SpecifiedTradePaymentTerms>
    <ram:SpecifiedTradePaymentTerms>
      <ram:DueDateDateTime><udt:DateTimeString format="102">20260807</udt:DateTimeString></ram:DueDateDateTime>
    </ram:SpecifiedTradePaymentTerms>`,
    );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)).toMatchObject({
      dueDate: null,
      paymentTermDates: ["2026-07-07", "2026-08-07"],
      settlementReference: "000789",
      payments: [{ dueDate: null, reference: null }],
    });
    const text = eInvoiceDocumentText(preview);
    expect(text).toContain("Payment term due date: 2026-07-07");
    expect(text).toContain("Payment term due date: 2026-08-07");
    expect(text).not.toContain("Due date:");
    expect(text).not.toContain("due 2026-07-07");
  });
});

describe("structured invoice reading", () => {
  test("keeps ISDOC header references separate from line and payment identifiers", async () => {
    const xml = isdocXml().replace(
      "<InvoiceLines>",
      () => `<OriginalDocumentReferences xmlns:x="urn:extension">
      <OriginalDocumentReference id="A"><ID>00042</ID></OriginalDocumentReference>
      <OriginalDocumentReference><ID>first</ID><ID>second</ID></OriginalDocumentReference>
      <OriginalDocumentReference><ID>part<x:ID/>ial</ID></OriginalDocumentReference>
      <OriginalDocumentReference><x:ID>other</x:ID></OriginalDocumentReference>
      <x:OriginalDocumentReference><ID>foreign</ID></x:OriginalDocumentReference>
      <OriginalDocumentReference><ID>${"x".repeat(10_001)}</ID></OriginalDocumentReference>
      <OriginalDocumentReference><ID>A  02</ID></OriginalDocumentReference>
      <OriginalDocumentReference id="B"><ID>00042</ID></OriginalDocumentReference>
    </OriginalDocumentReferences><InvoiceLines>`,
    );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)?.precedingInvoices).toEqual([
      { number: "00042", issueDate: null },
      { number: "A  02", issueDate: null },
      { number: "00042", issueDate: null },
    ]);
    const text = eInvoiceDocumentText(preview);
    expect(text).toContain("Preceding invoice: 00042");
    expect(text).toContain("reference 20260042");
  });

  test("reads each UBL billing reference with its own stated issue date", async () => {
    const xml = ublXml().replace(
      "<cac:PaymentMeans>",
      `<cbc:BuyerReference>not-an-invoice</cbc:BuyerReference>
    <cac:BillingReference><cac:InvoiceDocumentReference>
      <cbc:ID>ADV-01</cbc:ID><cbc:IssueDate>2026-01-02</cbc:IssueDate>
    </cac:InvoiceDocumentReference></cac:BillingReference>
    <cac:BillingReference><cac:InvoiceDocumentReference>
      <cbc:ID>ADV-02</cbc:ID><cbc:IssueDate/><cbc:IssueDate>2026-02-02</cbc:IssueDate>
    </cac:InvoiceDocumentReference></cac:BillingReference>
    <cac:BillingReference><cac:InvoiceDocumentReference>
      <cac:ID>wrong namespace</cac:ID>
    </cac:InvoiceDocumentReference></cac:BillingReference>
    <cac:BillingReference><cac:InvoiceDocumentReference>
      <cbc:ID>ambiguous</cbc:ID><cbc:ID>different</cbc:ID>
    </cac:InvoiceDocumentReference></cac:BillingReference>
    <cac:PaymentMeans>`,
    );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)?.precedingInvoices).toEqual([
      { number: "ADV-01", issueDate: "2026-01-02" },
      { number: "ADV-02", issueDate: null },
    ]);
    expect(eInvoiceDocumentText(preview)).toContain(
      "Preceding invoice: ADV-01 (2026-01-02)",
    );
  });

  test("reads an ISDOC invoice with parties, lines, VAT, totals and payment", async () => {
    const { preview } = await read(xmlBytes(isdocXml()));
    expect(preview.syntax).toBe("isdoc");
    expect(preview.version).toBe("6.0.2");
    const [invoice] = preview.invoices;
    expect(invoice).toMatchObject({
      documentType: "invoice",
      typeCode: "1",
      number: "FV-2026-0042",
      issueDate: "2026-03-02",
      taxPointDate: "2026-02-28",
      dueDate: "2026-03-16",
      currency: "CZK",
      seller: {
        name: "Example Supplier s.r.o.",
        identifiers: [
          { kind: "registration", scheme: null, value: "00000001" },
          { kind: "vat", scheme: "VAT", value: "CZ00000001" },
        ],
        address: ["Example Street 1", "110 00 Praha", "Czech Republic"],
      },
      buyer: { name: "Example Customer a.s." },
      lineCount: 2,
      vatBreakdown: [
        {
          rate: "21",
          taxableAmount: "6000.00",
          taxAmount: "1260.00",
        },
      ],
      totals: {
        netAmount: "6000.00",
        taxAmount: "1260.00",
        grossAmount: "7260.00",
        prepaidAmount: "0.00",
        payableAmount: "7260.00",
      },
      payments: [
        {
          meansCode: "42",
          amount: "7260.00",
          accountNumber: "000000-0000000001",
          bankCode: "0000",
          iban: "CZ0000000000000000000001",
          bic: "EXAMCZPP",
          reference: "20260042",
        },
      ],
      notes: ["Legal services, February"],
    });
    expect(invoice?.lines[0]).toEqual({
      id: "1",
      description: "Consultation 1",
      quantity: "2",
      unitCode: "HUR",
      unitPrice: "1500.00",
      priceBasis: null,
      vatRate: "21",
      vatCategory: null,
      netAmount: "3000.00",
    });
  });

  test.each([
    "<PayableAmount>0.00</PayableAmount><PayableAmount>7260.00</PayableAmount>",
    "<PayableAmount>7260.00</PayableAmount><PayableAmount>0.00</PayableAmount>",
    "<PayableAmount/><PayableAmount>7260.00</PayableAmount>",
    "<PayableAmount>72<Note>6</Note>0.00</PayableAmount>",
  ])("withholds an ambiguous ISDOC amount (%s)", async (replacement) => {
    const xml = isdocXml().replace(
      "<PayableAmount>7260.00</PayableAmount>",
      () => replacement,
    );
    const { preview } = await read(xmlBytes(xml));
    expect(preview.invoices.at(0)?.totals).toMatchObject({
      payableAmount: null,
      grossAmount: "7260.00",
      prepaidAmount: "0.00",
    });
  });

  test("reads ISDOC totals only in the invoice namespace", async () => {
    const xml = isdocXml().replace(
      "<PayableAmount>",
      '<PayableAmount xmlns="urn:example:extension">99.00</PayableAmount><PayableAmount>',
    );
    const { preview } = await read(xmlBytes(xml));
    expect(preview.invoices.at(0)?.totals.payableAmount).toBe("7260.00");
  });

  test("keeps repeated ISDOC bands and checks each tax amount in its own band", async () => {
    const xml = isdocXml().replace(
      "</TaxSubTotal>",
      `</TaxSubTotal>
        <TaxSubTotal xmlns="urn:example:extension"><TaxAmount>99.00</TaxAmount></TaxSubTotal>
        <TaxSubTotal><TaxAmount>4.00</TaxAmount><TaxAmount>7.00</TaxAmount></TaxSubTotal>`,
    );
    const { preview } = await read(xmlBytes(xml));
    const invoice = preview.invoices.at(0);
    expect(invoice?.vatBreakdown.map((band) => band.taxAmount)).toEqual([
      "1260.00",
      null,
    ]);
    expect(invoice?.totals.taxAmount).toBe("1260.00");
  });

  test("withholds repeated ISDOC totals without losing the invoice lines", async () => {
    const xml = isdocXml().replace(
      "</Invoice>",
      "<LegalMonetaryTotal/><TaxTotal/></Invoice>",
    );
    const { preview } = await read(xmlBytes(xml));
    const invoice = preview.invoices.at(0);
    expect(invoice?.totals).toMatchObject({
      netAmount: null,
      taxAmount: null,
      grossAmount: null,
      prepaidAmount: null,
      payableAmount: null,
    });
    expect(invoice?.lines).toHaveLength(2);
  });

  test("keeps the ISDOC gross deduction and difference apart from paid deposits", async () => {
    const xml = isdocXml()
      .replace(
        "<PaidDepositsAmount>0.00</PaidDepositsAmount>",
        `<AlreadyClaimedTaxInclusiveAmount>1210.00</AlreadyClaimedTaxInclusiveAmount>
         <DifferenceTaxInclusiveAmount>6050.00</DifferenceTaxInclusiveAmount>
         <PaidDepositsAmount>50.00</PaidDepositsAmount>`,
      )
      .replace("<PayableAmount>7260.00", "<PayableAmount>6000.00")
      .replace("<PaidAmount>7260.00", "<PaidAmount>6000.00");
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)?.totals).toMatchObject({
      grossAmount: "7260.00",
      alreadyClaimedGross: "1210.00",
      grossDifference: "6050.00",
      prepaidAmount: "50.00",
      payableAmount: "6000.00",
    });
    expect(eInvoiceDocumentText(preview)).toContain(
      "already claimed with VAT 1210.00 CZK; difference with VAT 6050.00 CZK; prepaid 50.00 CZK; payable 6000.00 CZK",
    );
  });

  test("reads only stated ISDOC totals and keeps a stated zero", async () => {
    const xml = isdocXml()
      .replace(
        "<TaxSubTotal>",
        "<TaxSubTotal><AlreadyClaimedTaxInclusiveAmount>1.00</AlreadyClaimedTaxInclusiveAmount>",
      )
      .replace(
        "<PaidDepositsAmount>",
        "<DifferenceTaxInclusiveAmount>0.00</DifferenceTaxInclusiveAmount><PaidDepositsAmount>",
      );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)?.totals).toMatchObject({
      alreadyClaimedGross: null,
      grossDifference: "0.00",
    });
    const text = eInvoiceDocumentText(preview);
    expect(text).not.toContain("already claimed");
    expect(text).toContain("difference with VAT 0.00 CZK");
  });

  test("keeps the line count when a long invoice is cut short", async () => {
    const lines = E_INVOICE_PREVIEW_MAX_LINES + 5;
    const preview = await listed(await read(xmlBytes(isdocXml({ lines }))));
    expect(preview.invoices[0]?.lines).toHaveLength(
      E_INVOICE_PREVIEW_MAX_LINES,
    );
    expect(preview.invoices[0]?.lineCount).toBe(lines);
    expect(eInvoiceDocumentText(preview)).toContain(
      `Lines (${E_INVOICE_PREVIEW_MAX_LINES} of ${lines}):`,
    );
  });

  test.each([true, false])(
    "opens an ISDOCX package and its supplements (manifest %p)",
    async (manifest) => {
      const document = await read(await isdocxPackage({ manifest }));
      expect(document.preview.syntax).toBe("isdoc");
      expect(document.preview.invoices[0]?.number).toBe("FV-2026-0042");
      // The package's path is a claim; the part is named by its base name.
      expect((await listed(document)).attachments).toEqual([
        {
          part: "attachment:0",
          fileName: "delivery-note.txt",
          description: null,
          mediaType: "text/plain",
          sizeBytes: SAMPLE_ATTACHMENT_TEXT.length,
        },
      ]);
      expect(attachmentText(document, 0)).toBe(SAMPLE_ATTACHMENT_TEXT);
    },
  );

  test("reads every invoice of a FatturaPA batch and its embedded attachment", async () => {
    const document = await read(xmlBytes(fatturaPaXml({ bodies: 2 })));
    const { preview } = document;
    expect(preview).toMatchObject({ syntax: "fatturaPA", version: "FPR12" });
    expect(preview.invoices.map(({ number }) => number)).toEqual([
      "2026/1",
      "2026/2",
    ]);
    expect(preview.invoices[0]).toMatchObject({
      documentType: "invoice",
      typeCode: "TD01",
      issueDate: "2026-04-10",
      dueDate: "2026-05-10",
      currency: "EUR",
      seller: {
        name: "Esempio Fornitore S.r.l.",
        identifiers: [
          { kind: "vat", scheme: "IdFiscaleIVA", value: "IT00000000001" },
        ],
        address: ["Via Esempio 1", "00100 Roma (RM)", "IT"],
      },
      buyer: {
        name: "Mario Esempio",
        identifiers: [
          { kind: "tax", scheme: "CodiceFiscale", value: "XXXXXX00X00X000X" },
        ],
      },
      lines: [
        {
          description: "Consulenza",
          quantity: "4.00",
          unitCode: "ore",
          unitPrice: "250.00",
          vatRate: "22.00",
          netAmount: "1000.00",
        },
      ],
      vatBreakdown: [
        { rate: "22.00", taxableAmount: "1000.00", taxAmount: "220.00" },
      ],
      // Only the document total is stated; its parts are never computed.
      totals: { grossAmount: "1220.00", netAmount: null, taxAmount: null },
      payments: [
        {
          meansCode: "MP05",
          amount: "1220.00",
          iban: "IT00X0000000000000000000001",
        },
      ],
      notes: ["Synthetic consulting fees"],
    });
    expect((await listed(document)).attachments).toEqual([
      {
        part: "attachment:0",
        fileName: "bolla.txt",
        description: "Delivery note",
        mediaType: "text/plain",
        sizeBytes: SAMPLE_ATTACHMENT_TEXT.length,
      },
    ]);
    expect(attachmentText(document, 0)).toBe(SAMPLE_ATTACHMENT_TEXT);
  });

  test("a foreign UBL VAT total cannot relabel a subtotal or the amount due", async () => {
    const xml = ublXml()
      .replace(
        '<cbc:TaxAmount currencyID="EUR">19.00',
        '<cbc:TaxAmount currencyID="CZK">470.00',
      )
      .replace('<cbc:TaxAmount currencyID="EUR">19.00', "<cbc:TaxAmount>470.00")
      .replace(
        '<cbc:PayableAmount currencyID="EUR">119.00',
        '<cbc:PayableAmount currencyID="CZK">2910.00',
      )
      .replace(
        '<cbc:PriceAmount currencyID="EUR">1.00',
        '<cbc:PriceAmount currencyID="CZK">24.50',
      );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)).toMatchObject({
      currency: "EUR",
      lines: [{ unitPrice: null, netAmount: "100.00" }],
      vatBreakdown: [{ taxableAmount: "100.00", taxAmount: null }],
      totals: { taxAmount: null, grossAmount: "119.00", payableAmount: null },
    });
    const text = eInvoiceDocumentText(preview);
    expect(text).toContain("119.00 EUR");
    for (const other of ["470.00", "2910.00", "24.50"]) {
      expect(text).not.toContain(other);
    }
  });

  test("a UBL subtotal cannot inherit a currency from a parent with two amounts", async () => {
    const xml = ublXml()
      .replace(
        "<cac:TaxTotal>",
        '<cac:TaxTotal><cbc:TaxAmount currencyID="GBP">16.00</cbc:TaxAmount>',
      )
      .replace(
        '<cbc:TaxableAmount currencyID="EUR">100.00',
        "<cbc:TaxableAmount>84.00",
      );
    const { preview } = await read(xmlBytes(xml));
    expect(preview.invoices.at(0)).toMatchObject({
      totals: { taxAmount: "19.00" },
      vatBreakdown: [{ taxableAmount: null, taxAmount: "19.00" }],
    });
  });

  test("a UBL credit note keeps the invoice VAT when the accounting currency comes first", async () => {
    const xml = ublXml("CreditNote").replace(
      "<cac:TaxTotal>",
      '<cac:TaxTotal><cbc:TaxAmount currencyID="GBP">16.00</cbc:TaxAmount></cac:TaxTotal><cac:TaxTotal>',
    );
    const { preview } = await read(xmlBytes(xml));
    expect(preview.invoices.at(0)?.totals.taxAmount).toBe("19.00");
  });

  test("does not invent a currency for tagged amounts or shorten the amount due", async () => {
    const xml = ciiXml()
      .replace("<ram:InvoiceCurrencyCode>EUR</ram:InvoiceCurrencyCode>", "")
      .replace(
        "<ram:DuePayableAmount>120.00",
        () => `<ram:DuePayableAmount>${"9".repeat(10_001)}`,
      );
    const { preview } = await read(xmlBytes(xml));
    expect(preview.invoices.at(0)).toMatchObject({
      currency: null,
      totals: { taxAmount: null, grossAmount: "120.00", payableAmount: null },
    });
  });

  test.each<[string, string | null]>([
    ['<ram:TaxTotalAmount currencyID="USD">22.00</ram:TaxTotalAmount>', null],
    ['<ram:TaxTotalAmount currencyID="">20.00</ram:TaxTotalAmount>', null],
    ["<ram:TaxTotalAmount>20.00</ram:TaxTotalAmount>", "20.00"],
    [
      '<ram:TaxTotalAmount>44.00</ram:TaxTotalAmount><ram:TaxTotalAmount currencyID="EUR">20.00</ram:TaxTotalAmount>',
      "20.00",
    ],
    [
      '<ram:TaxTotalAmount currencyID="USD">22.00</ram:TaxTotalAmount><ram:TaxTotalAmount>20.00</ram:TaxTotalAmount>',
      null,
    ],
    [
      '<ram:TaxTotalAmount currencyID="EUR">20.00</ram:TaxTotalAmount><ram:TaxTotalAmount currencyID="EUR">21.00</ram:TaxTotalAmount>',
      null,
    ],
    [
      '<ram:TaxTotalAmount currencyID="EUR">20.00</ram:TaxTotalAmount><ram:TaxTotalAmount currencyID="USD">22.00</ram:TaxTotalAmount>',
      "20.00",
    ],
  ])(
    "selects only the stated CII invoice VAT from %s",
    async (values, expected) => {
      const xml = ciiXml()
        .replace(
          '<ram:TaxTotalAmount currencyID="EUR">20.00</ram:TaxTotalAmount>',
          () => values,
        )
        .replace(
          "<ram:ChargeAmount>50.00",
          '<ram:ChargeAmount currencyID="USD">55.00',
        )
        .replace(
          "<ram:DuePayableAmount>120.00",
          '<ram:DuePayableAmount currencyID="USD">130.00',
        );
      const { preview } = await read(xmlBytes(xml));
      expect(preview.invoices.at(0)).toMatchObject({
        currency: "EUR",
        lines: [{ unitPrice: null, netAmount: "100.00" }],
        totals: {
          netAmount: "100.00",
          taxAmount: expected,
          grossAmount: "120.00",
          payableAmount: null,
        },
      });
    },
  );

  test("UBL credit note adjustments keep their direction, order and document scope", async () => {
    const xml = ublXml("CreditNote")
      .replace(
        "<cac:TaxTotal>",
        `
        <cac:AllowanceCharge>
          <cbc:ChargeIndicator>1</cbc:ChargeIndicator>
          <cbc:AllowanceChargeReason>Postage</cbc:AllowanceChargeReason>
          <cbc:AllowanceChargeReason>Handling</cbc:AllowanceChargeReason>
          <cbc:Amount currencyID="EUR">5.00</cbc:Amount>
        </cac:AllowanceCharge>
        <cac:AllowanceCharge>
          <cbc:ChargeIndicator>0</cbc:ChargeIndicator>
          <cbc:Amount currencyID="EUR">5.00</cbc:Amount>
        </cac:AllowanceCharge>
        <cac:TaxTotal>`,
      )
      .replace(
        "<cbc:PayableAmount",
        `
        <cbc:AllowanceTotalAmount currencyID="EUR">5.00</cbc:AllowanceTotalAmount>
        <cbc:ChargeTotalAmount currencyID="EUR">5.00</cbc:ChargeTotalAmount>
        <cbc:PayableAmount`,
      )
      .replace(
        "<cac:Item>",
        `
        <cac:AllowanceCharge>
          <cbc:ChargeIndicator>true</cbc:ChargeIndicator>
          <cbc:Amount currencyID="EUR">3.00</cbc:Amount>
        </cac:AllowanceCharge>
        <cac:Item>`,
      );
    const preview = await listed(await read(xmlBytes(xml)));
    const invoice = preview.invoices.at(0);
    expect(invoice?.documentAdjustments).toEqual([
      { kind: "charge", amount: "5.00", reasons: ["Postage", "Handling"] },
      { kind: "allowance", amount: "5.00", reasons: [] },
    ]);
    expect(invoice?.totals).toMatchObject({
      lineNetTotal: "100.00",
      allowanceTotal: "5.00",
      chargeTotal: "5.00",
      netAmount: "100.00",
      prepaidAmount: null,
    });
    const text = eInvoiceDocumentText(preview);
    expect(text).toContain("Charge: 5.00 EUR; Postage; Handling");
    expect(text).toContain("Allowance: 5.00 EUR");
    expect(text).toContain(
      "lines 100.00 EUR; allowances 5.00 EUR; charges 5.00 EUR; net 100.00 EUR",
    );
  });

  test("UBL adjustments keep stated reasons without guessing ambiguous fields", async () => {
    const xml = ublXml()
      .replace(
        "<cac:TaxTotal>",
        `
        <cac:AllowanceCharge>
          <cbc:ChargeIndicator>true</cbc:ChargeIndicator>
          <cbc:ChargeIndicator>false</cbc:ChargeIndicator>
          <cbc:AllowanceChargeReason>Delivery</cbc:AllowanceChargeReason>
          <cbc:Amount currencyID="USD">7.00</cbc:Amount>
        </cac:AllowanceCharge>
        <cac:AllowanceCharge>
          <cbc:ChargeIndicator>true</cbc:ChargeIndicator>
          <cbc:Amount>8</cbc:Amount>
          <cbc:Amount>9</cbc:Amount>
        </cac:AllowanceCharge>
        <cac:TaxTotal>`,
      )
      .replace(
        "<cbc:PayableAmount",
        `
        <cbc:AllowanceTotalAmount currencyID="USD">7.00</cbc:AllowanceTotalAmount>
        <cbc:ChargeTotalAmount>8</cbc:ChargeTotalAmount>
        <cbc:ChargeTotalAmount>9</cbc:ChargeTotalAmount>
        <cbc:PayableAmount`,
      );
    const preview = await listed(await read(xmlBytes(xml)));
    expect(preview.invoices.at(0)?.documentAdjustments).toEqual([
      { kind: "unspecified", amount: null, reasons: ["Delivery"] },
      { kind: "charge", amount: null, reasons: [] },
    ]);
    expect(preview.invoices.at(0)?.totals).toMatchObject({
      allowanceTotal: null,
      chargeTotal: null,
    });
    expect(eInvoiceDocumentText(preview)).toContain("Adjustment: Delivery");
  });

  test("reads a UBL invoice and a UBL credit note", async () => {
    const invoice = await read(xmlBytes(ublXml()));
    expect(invoice.preview).toMatchObject({
      syntax: "ubl",
      version:
        "urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0",
    });
    expect(invoice.preview.invoices[0]).toMatchObject({
      documentType: "invoice",
      typeCode: "380",
      number: "UBL-0007",
      dueDate: "2026-06-03",
      currency: "EUR",
      seller: {
        name: "Beispiel Lieferant GmbH",
        identifiers: [
          { kind: "vat", scheme: "VAT", value: "DE000000001" },
          { kind: "registration", scheme: "0002", value: "HRB 00000" },
          { kind: "other", scheme: "0088", value: "0000000000001" },
        ],
        address: ["Musterweg 1", "10115 Berlin", "DE"],
      },
      lines: [
        {
          description: "Synthetic widget",
          quantity: "10",
          unitCode: "C62",
          unitPrice: "1.00",
          priceBasis: { quantity: "0.1", unitCode: "C62" },
          vatRate: "19",
          vatCategory: "S",
          netAmount: "100.00",
        },
      ],
      totals: {
        netAmount: "100.00",
        taxAmount: "19.00",
        grossAmount: "119.00",
        payableAmount: "119.00",
      },
      payments: [
        {
          meansCode: "58",
          iban: "DE00000000000000000001",
          bic: "EXAMDEFF",
          reference: "UBL-0007",
        },
      ],
    });
    expect(attachmentText(invoice, 0)).toBe(SAMPLE_ATTACHMENT_TEXT);
    expect((await listed(invoice)).attachments[0]).toMatchObject({
      fileName: "delivery-note.txt",
      description: "Delivery note",
    });

    const credit = await read(xmlBytes(ublXml("CreditNote")));
    expect(credit.preview.invoices[0]).toMatchObject({
      documentType: "creditNote",
      typeCode: "381",
      lines: [{ quantity: "10" }],
    });
  });

  test("lists a number the file states twice once, under its more specific kind", async () => {
    // A Peppol supplier's electronic address is often its VAT number, in
    // the VAT address scheme for its country (9930 for Germany).
    const xml = ublXml().replace(
      '<cbc:EndpointID schemeID="0088">0000000000001</cbc:EndpointID>',
      '<cbc:EndpointID schemeID="9930">de 000000001</cbc:EndpointID>',
    );
    const { preview } = await read(xmlBytes(xml));
    expect(preview.invoices[0]?.seller.identifiers).toEqual([
      { kind: "vat", scheme: "VAT", value: "DE000000001" },
      { kind: "registration", scheme: "0002", value: "HRB 00000" },
    ]);

    // An electronic address in a VAT scheme that differs from the stated VAT
    // number is still the party's VAT number.
    const other = ublXml().replace(
      '<cbc:EndpointID schemeID="0088">0000000000001</cbc:EndpointID>',
      '<cbc:EndpointID schemeID="9930">DE000000099</cbc:EndpointID>',
    );
    const { preview: otherPreview } = await read(xmlBytes(other));
    expect(otherPreview.invoices[0]?.seller.identifiers).toContainEqual({
      kind: "vat",
      scheme: "9930",
      value: "DE000000099",
    });
  });

  test("keeps two addresses that differ only in punctuation", async () => {
    // Peppol scheme 0202 carries certified mailboxes: a.b@ and ab@ differ.
    const xml = ublXml().replace(
      '<cbc:EndpointID schemeID="0088">0000000000001</cbc:EndpointID>',
      '<cbc:EndpointID schemeID="0202">a.b@pec.example.invalid</cbc:EndpointID><cac:PartyIdentification><cbc:ID schemeID="0202">ab@pec.example.invalid</cbc:ID></cac:PartyIdentification>',
    );
    const { preview } = await read(xmlBytes(xml));
    const values = preview.invoices[0]?.seller.identifiers.map(
      ({ value }) => value,
    );
    expect(values).toContain("a.b@pec.example.invalid");
    expect(values).toContain("ab@pec.example.invalid");
  });

  test("keeps opaque identifiers that differ only in punctuation", async () => {
    const xml = ublXml().replace(
      '<cbc:EndpointID schemeID="0088">0000000000001</cbc:EndpointID>',
      "<cac:PartyIdentification><cbc:ID>A-1</cbc:ID></cac:PartyIdentification><cac:PartyIdentification><cbc:ID>A1</cbc:ID></cac:PartyIdentification>",
    );
    const { preview } = await read(xmlBytes(xml));
    const values = preview.invoices[0]?.seller.identifiers.map(
      ({ value }) => value,
    );
    expect(values).toContain("A-1");
    expect(values).toContain("A1");
  });

  test("search and AI text names units and identifier schemes", async () => {
    const text = eInvoiceDocumentText(
      await listed(await read(xmlBytes(ublXml()))),
    );
    for (const value of [
      "VAT ID: DE000000001",
      "Registration number (SIRENE): HRB 00000",
      "GLN: 0000000000001",
      "quantity 10 units (C62); unit price 1.00 per 0.1 units (C62)",
    ]) {
      expect(text).toContain(value);
    }
  });

  test("reads a CII invoice and writes its compact dates as calendar dates", async () => {
    const { preview } = await read(xmlBytes(ciiXml()));
    expect(preview).toMatchObject({
      syntax: "cii",
      version: "urn:cen.eu:en16931:2017",
    });
    expect(preview.invoices[0]).toMatchObject({
      documentType: "invoice",
      number: "CII-0099",
      settlementReference: "000789",
      issueDate: "2026-06-07",
      dueDate: "2026-07-07",
      currency: "EUR",
      seller: {
        name: "Exemple Vendeur SAS",
        identifiers: [
          { kind: "vat", scheme: "VA", value: "FR00000000001" },
          { kind: "registration", scheme: "0002", value: "00000000000000" },
        ],
      },
      buyer: { name: "Exemple Client SARL" },
      lines: [
        {
          id: "1",
          description: "Synthetic licence",
          quantity: "2",
          unitPrice: "50.00",
          vatRate: "20",
          netAmount: "100.00",
        },
      ],
      vatBreakdown: [
        {
          rate: "20",
          category: "S",
          taxableAmount: "100.00",
          taxAmount: "20.00",
        },
      ],
      totals: {
        netAmount: "100.00",
        taxAmount: "20.00",
        grossAmount: "120.00",
        payableAmount: "120.00",
      },
      payments: [
        {
          meansCode: "58",
          iban: "FR0000000000000000000000001",
          reference: null,
          dueDate: "2026-07-07",
        },
      ],
      notes: ["Synthetic subscription"],
    });
  });

  test("shows only an IBAN as one and keeps another account identifier", async () => {
    const { preview } = await read(
      xmlBytes(ublXml("Invoice", { accountId: "0000000001" })),
    );
    expect(preview.invoices[0]?.payments[0]).toMatchObject({
      iban: null,
      accountNumber: "0000000001",
    });
  });

  test("keeps a large invoice's preview within its byte budget", async () => {
    const lines = E_INVOICE_PREVIEW_MAX_LINES;
    const { preview } = await read(
      xmlBytes(ublXml("Invoice", { lines, description: "w".repeat(6000) })),
    );
    const [invoice] = preview.invoices;
    expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThanOrEqual(
      E_INVOICE_PREVIEW_MAX_JSON_BYTES,
    );
    expect(invoice?.lineCount).toBe(lines);
    expect(invoice?.lines.length).toBeGreaterThan(0);
    expect(invoice?.lines.length).toBeLessThan(lines);
    expect(invoice?.totals.payableAmount).toBe("119.00");
  });

  test("refuses an invoice that cannot fit without dropping more than lines", async () => {
    const notes = `<cbc:Note>${"n".repeat(9000)}</cbc:Note>`.repeat(400);
    const xml = ublXml().replace(
      "<cbc:Note>Synthetic order 7</cbc:Note>",
      () => notes,
    );
    const refused = await readEInvoiceFile(xmlBytes(xml));
    expect(refused.isErr() && refused.error).toMatchObject({
      reason: "limit",
    });
  });

  test("never drops an invoice of a batch to fit it", async () => {
    const bodies = 40;
    const { preview } = await read(xmlBytes(fatturaPaXml({ bodies })));
    expect(preview.invoices).toHaveLength(bodies);
  });

  test("search and AI text carries the same fields the preview shows", async () => {
    const text = eInvoiceDocumentText(
      await listed(await read(xmlBytes(isdocXml()))),
    );
    for (const value of [
      "ISDOC structured invoice, 6.0.2.",
      "Invoice FV-2026-0042 (type 1)",
      "Seller: Example Supplier s.r.o.",
      "VAT ID: CZ00000001",
      "Buyer: Example Customer a.s.",
      "1. Consultation 1; quantity 2 hours (HUR); unit price 1500.00; VAT 21; net 3000.00 CZK",
      "Totals: net 6000.00 CZK; VAT 1260.00 CZK; gross 7260.00 CZK",
      "IBAN CZ0000000000000000000001",
      "reference 20260042",
    ]) {
      expect(text).toContain(value);
    }
  });
});
