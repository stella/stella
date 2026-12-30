import type { EInvoice } from "@stll/api-contract/e-invoice";
import {
  addressLines,
  amountInCurrency,
  at,
  capLines,
  childrenOf,
  documentTypeFromUnCode,
  type EmbeddedInvoiceFile,
  invoiceAttribute,
  invoiceFieldsIn,
  type InvoiceXmlNode,
  joined,
  type ParsedEInvoice,
  statedQuantity,
  statedValues,
  textAt,
  textOf,
} from "@stll/invoicing/e-invoice-nodes";

// UN/CEFACT Cross Industry Invoice D16B as bound to EN 16931 by
// CEN/TS 16931-3-3 (Factur-X / ZUGFeRD XML, XRechnung CII).

// UNTDID 2379 format 102 is a calendar date written CCYYMMDD.
const CALENDAR_DATE = /^(\d{4})(\d{2})(\d{2})$/u;

const dateOf = (node: InvoiceXmlNode | undefined): string | null => {
  const value = at(node, "DateTimeString") ?? at(node, "DateString");
  const text = textOf(value);
  if (text === null) {
    return null;
  }
  if (invoiceAttribute(value, "format") !== "102") {
    return text;
  }
  const match = CALENDAR_DATE.exec(text);
  const year = match?.[1];
  const month = match?.[2];
  const day = match?.[3];
  return year !== undefined && month !== undefined && day !== undefined
    ? `${year}-${month}-${day}`
    : text;
};

// UNTDID 1153 scheme ids on a tax registration: VA is a VAT id, FC a tax number.
const taxIdentifierKind = (scheme: string | null) =>
  scheme === "VA" ? ("vat" as const) : ("tax" as const);

const party = (node: InvoiceXmlNode | undefined): EInvoice["seller"] => {
  const address = at(node, "PostalTradeAddress");
  const legal = at(node, "SpecifiedLegalOrganization", "ID");
  return {
    name: textAt(node, "Name"),
    identifiers: [
      ...childrenOf(node, "SpecifiedTaxRegistration").flatMap(
        (registration) => {
          const id = at(registration, "ID");
          const value = textOf(id);
          const scheme = invoiceAttribute(id, "schemeID");
          return value === null
            ? []
            : [{ kind: taxIdentifierKind(scheme), scheme, value }];
        },
      ),
      ...(textOf(legal) === null
        ? []
        : [
            {
              kind: "registration" as const,
              scheme: invoiceAttribute(legal, "schemeID"),
              value: textOf(legal) ?? "",
            },
          ]),
      ...[...childrenOf(node, "ID"), ...childrenOf(node, "GlobalID")].flatMap(
        (id) => {
          const value = textOf(id);
          return value === null
            ? []
            : [
                {
                  kind: "other" as const,
                  scheme: invoiceAttribute(id, "schemeID"),
                  value,
                },
              ];
        },
      ),
    ],
    address: addressLines(
      textAt(address, "LineOne"),
      textAt(address, "LineTwo"),
      textAt(address, "LineThree"),
      joined(" ", textAt(address, "PostcodeCode"), textAt(address, "CityName")),
      textAt(address, "CountrySubDivisionName"),
      textAt(address, "CountryID"),
    ),
  };
};

const ram = invoiceFieldsIn(
  "urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100",
);

export const readCiiInvoice = (root: InvoiceXmlNode): ParsedEInvoice => {
  const document = at(root, "ExchangedDocument");
  const transaction = at(root, "SupplyChainTradeTransaction");
  const agreement = at(transaction, "ApplicableHeaderTradeAgreement");
  const settlement = ram.one(transaction, "ApplicableHeaderTradeSettlement");
  const summation = ram.one(
    settlement,
    "SpecifiedTradeSettlementHeaderMonetarySummation",
  );
  const terms = childrenOf(settlement, "SpecifiedTradePaymentTerms");
  const taxes = childrenOf(settlement, "ApplicableTradeTax");
  const lines = childrenOf(transaction, "IncludedSupplyChainTradeLineItem");
  const typeCode = textAt(document, "TypeCode");
  const currency = ram.text(settlement, "InvoiceCurrencyCode");
  const amount = ram.amountsIn(currency);
  const dueDate =
    terms
      .map((term) => dateOf(at(term, "DueDateDateTime")))
      .find((date) => date !== null) ?? null;
  const invoice: EInvoice = {
    documentType: documentTypeFromUnCode(typeCode),
    typeCode,
    number: textAt(document, "ID"),
    issueDate: dateOf(at(document, "IssueDateTime")),
    taxPointDate:
      taxes
        .map((tax) => dateOf(at(tax, "TaxPointDate")))
        .find((date) => date !== null) ?? null,
    dueDate,
    currency,
    seller: party(at(agreement, "SellerTradeParty")),
    buyer: party(at(agreement, "BuyerTradeParty")),
    lines: capLines(
      lines.map((line) => {
        const quantity = at(
          line,
          "SpecifiedLineTradeDelivery",
          "BilledQuantity",
        );
        const lineSettlement = ram.one(line, "SpecifiedLineTradeSettlement");
        const price = ram.one(
          ram.one(line, "SpecifiedLineTradeAgreement"),
          "NetPriceProductTradePrice",
        );
        const product = at(line, "SpecifiedTradeProduct");
        return {
          id: textAt(line, "AssociatedDocumentLineDocument", "LineID"),
          description:
            textAt(product, "Name") ?? textAt(product, "Description"),
          quantity: textOf(quantity),
          unitCode: invoiceAttribute(quantity, "unitCode"),
          unitPrice: amount(price, "ChargeAmount"),
          priceBasis: statedQuantity(at(price, "BasisQuantity")),
          vatRate: textAt(
            lineSettlement,
            "ApplicableTradeTax",
            "RateApplicablePercent",
          ),
          vatCategory: textAt(
            lineSettlement,
            "ApplicableTradeTax",
            "CategoryCode",
          ),
          netAmount: amount(
            ram.one(
              lineSettlement,
              "SpecifiedTradeSettlementLineMonetarySummation",
            ),
            "LineTotalAmount",
          ),
        };
      }),
    ),
    lineCount: lines.length,
    vatBreakdown: taxes.map((tax) => ({
      rate: textAt(tax, "RateApplicablePercent"),
      category: textAt(tax, "CategoryCode"),
      taxableAmount: amount(tax, "BasisAmount"),
      taxAmount: amount(tax, "CalculatedAmount"),
      exemptionReason: textAt(tax, "ExemptionReason"),
    })),
    totals: {
      netAmount: amount(summation, "TaxBasisTotalAmount"),
      taxAmount: amountInCurrency(
        ram.all(summation, "TaxTotalAmount"),
        currency,
      ),
      grossAmount: amount(summation, "GrandTotalAmount"),
      prepaidAmount: amount(summation, "TotalPrepaidAmount"),
      payableAmount: amount(summation, "DuePayableAmount"),
    },
    payments: childrenOf(
      settlement,
      "SpecifiedTradeSettlementPaymentMeans",
    ).map((means) => {
      const account = at(means, "PayeePartyCreditorFinancialAccount");
      return {
        meansCode: textAt(means, "TypeCode"),
        dueDate,
        amount: null,
        iban: textAt(account, "IBANID"),
        bic: textAt(
          means,
          "PayeeSpecifiedCreditorFinancialInstitution",
          "BICID",
        ),
        accountNumber: textAt(account, "ProprietaryID"),
        bankCode: null,
        reference: textAt(settlement, "PaymentReference"),
      };
    }),
    notes: statedValues([
      ...childrenOf(document, "IncludedNote").map((note) =>
        textAt(note, "Content"),
      ),
      ...terms.map((term) => textAt(term, "Description")),
    ]),
  };
  return {
    version: textAt(
      root,
      "ExchangedDocumentContext",
      "GuidelineSpecifiedDocumentContextParameter",
      "ID",
    ),
    invoices: [invoice],
    embedded: childrenOf(agreement, "AdditionalReferencedDocument").flatMap(
      (reference): EmbeddedInvoiceFile[] => {
        const object = at(reference, "AttachmentBinaryObject");
        const base64 = object?.text ?? "";
        if (base64.trim() === "") {
          return [];
        }
        return [
          {
            fileName:
              invoiceAttribute(object, "filename") ??
              textAt(reference, "IssuerAssignedID") ??
              "attachment",
            description:
              textAt(reference, "Name") ??
              textAt(reference, "IssuerAssignedID"),
            base64,
          },
        ];
      },
    ),
  };
};
