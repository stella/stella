import type { EInvoice } from "@stll/api-contract/e-invoice";
import { isVatAddressScheme } from "@stll/api-contract/e-invoice-codes";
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
  isIbanShaped,
  joined,
  type ParsedEInvoice,
  paymentCalendarDate,
  sharedPaymentDate,
  statedQuantity,
  statedValues,
  textAt,
  textOf,
} from "@stll/invoicing/e-invoice-nodes";

// OASIS UBL 2.1 Invoice and CreditNote as bound to EN 16931 by
// CEN/TS 16931-3-2 (Peppol BIS Billing 3.0, XRechnung UBL).

const aggregate = invoiceFieldsIn(
  "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2",
);
const basic = invoiceFieldsIn(
  "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2",
);

const party = (node: InvoiceXmlNode | undefined): EInvoice["seller"] => {
  const address = at(node, "PostalAddress");
  const legal = at(node, "PartyLegalEntity");
  const legalId = at(legal, "CompanyID");
  const endpoint = at(node, "EndpointID");
  return {
    name:
      textAt(node, "PartyName", "Name") ??
      textOf(at(legal, "RegistrationName")),
    identifiers: [
      ...childrenOf(node, "PartyTaxScheme").flatMap((scheme) => {
        const value = textAt(scheme, "CompanyID");
        const schemeId = textAt(scheme, "TaxScheme", "ID");
        if (value === null) {
          return [];
        }
        return [
          {
            kind: schemeId === "VAT" ? ("vat" as const) : ("tax" as const),
            scheme: schemeId,
            value,
          },
        ];
      }),
      ...(textOf(legalId) === null
        ? []
        : [
            {
              kind: "registration" as const,
              scheme: invoiceAttribute(legalId, "schemeID"),
              value: textOf(legalId) ?? "",
            },
          ]),
      ...childrenOf(node, "PartyIdentification").flatMap((identification) => {
        const id = at(identification, "ID");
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
      }),
      // The electronic address (BT-34, BT-49): a VAT number when its
      // scheme is a VAT one, so it is listed once, as the VAT id.
      ...(textOf(endpoint) === null
        ? []
        : [
            {
              kind: isVatAddressScheme(invoiceAttribute(endpoint, "schemeID"))
                ? ("vat" as const)
                : ("other" as const),
              scheme: invoiceAttribute(endpoint, "schemeID"),
              value: textOf(endpoint) ?? "",
            },
          ]),
    ],
    address: addressLines(
      textAt(address, "StreetName"),
      textAt(address, "AdditionalStreetName"),
      textAt(address, "AddressLine", "Line"),
      joined(" ", textAt(address, "PostalZone"), textAt(address, "CityName")),
      textAt(address, "CountrySubentity"),
      textAt(address, "Country", "IdentificationCode"),
    ),
  };
};

const adjustmentKind = (node: InvoiceXmlNode) => {
  const indicator = basic.text(node, "ChargeIndicator");
  if (indicator === "true" || indicator === "1") {
    return "charge";
  }
  if (indicator === "false" || indicator === "0") {
    return "allowance";
  }
  return "unspecified";
};

export const readUblInvoice = (root: InvoiceXmlNode): ParsedEInvoice => {
  const isCreditNote = root.localName === "CreditNote";
  const typeCode = textAt(
    root,
    isCreditNote ? "CreditNoteTypeCode" : "InvoiceTypeCode",
  );
  const currency = basic.text(root, "DocumentCurrencyCode");
  const amount = basic.amountsIn(currency);
  const lines = childrenOf(
    root,
    isCreditNote ? "CreditNoteLine" : "InvoiceLine",
  );
  const taxTotals = aggregate.all(root, "TaxTotal");
  const total = aggregate.one(root, "LegalMonetaryTotal");
  const payments = aggregate.all(root, "PaymentMeans").map((payment) => {
    const account = at(payment, "PayeeFinancialAccount");
    // BT-84 holds an IBAN for SEPA transfers and any other account
    // identifier otherwise; only an IBAN is shown as one.
    const accountId = textAt(account, "ID");
    const isIban = accountId !== null && isIbanShaped(accountId);
    return {
      meansCode: textAt(payment, "PaymentMeansCode"),
      dueDate: paymentCalendarDate(basic.text(payment, "PaymentDueDate")),
      amount: null,
      iban: isIban ? accountId : null,
      bic: textAt(account, "FinancialInstitutionBranch", "ID"),
      accountNumber: isIban ? null : accountId,
      bankCode: null,
      reference: textAt(payment, "PaymentID"),
    };
  });
  const documentType = documentTypeFromUnCode(typeCode);
  const invoice: EInvoice = {
    documentType:
      isCreditNote && documentType === "invoice" ? "creditNote" : documentType,
    typeCode,
    number: textAt(root, "ID"),
    precedingInvoices: aggregate
      .all(root, "BillingReference")
      .flatMap((reference) => {
        const invoiceReference = aggregate.one(
          reference,
          "InvoiceDocumentReference",
        );
        const number = basic.id(invoiceReference);
        return number === null
          ? []
          : [{ number, issueDate: basic.text(invoiceReference, "IssueDate") }];
      }),
    issueDate: textAt(root, "IssueDate"),
    taxPointDate: textAt(root, "TaxPointDate"),
    dueDate:
      basic.all(root, "DueDate").length > 0
        ? paymentCalendarDate(basic.text(root, "DueDate"))
        : sharedPaymentDate(payments.map(({ dueDate }) => dueDate)),
    currency,
    seller: party(at(root, "AccountingSupplierParty", "Party")),
    buyer: party(at(root, "AccountingCustomerParty", "Party")),
    lines: capLines(
      lines.map((line) => {
        const quantity =
          at(line, "InvoicedQuantity") ?? at(line, "CreditedQuantity");
        const item = at(line, "Item");
        return {
          id: textAt(line, "ID"),
          description: textAt(item, "Name") ?? textAt(item, "Description"),
          quantity: textOf(quantity),
          unitCode: invoiceAttribute(quantity, "unitCode"),
          unitPrice: amount(aggregate.one(line, "Price"), "PriceAmount"),
          priceBasis: statedQuantity(at(line, "Price", "BaseQuantity")),
          vatRate: textAt(item, "ClassifiedTaxCategory", "Percent"),
          vatCategory: textAt(item, "ClassifiedTaxCategory", "ID"),
          netAmount: amount(line, "LineExtensionAmount"),
        };
      }),
    ),
    lineCount: lines.length,
    documentAdjustments: aggregate.all(root, "AllowanceCharge").map((row) => ({
      kind: adjustmentKind(row),
      amount: amount(row, "Amount"),
      reasons: statedValues(
        basic
          .all(row, "AllowanceChargeReason")
          .map((reason) =>
            reason.children.length === 0 ? textOf(reason) : null,
          ),
      ),
    })),
    vatBreakdown: taxTotals.flatMap((taxTotal) => {
      // A subtotal under a foreign or ambiguous tax total needs its own currency.
      const parentAmounts = basic.all(taxTotal, "TaxAmount");
      const requireTag =
        parentAmounts.length > 1 ||
        (parentAmounts.length === 1 &&
          amountInCurrency(parentAmounts, currency) === null);
      const bandAmount = basic.amountsIn(currency, requireTag);
      return aggregate.all(taxTotal, "TaxSubtotal").map((subtotal) => ({
        rate: textAt(subtotal, "TaxCategory", "Percent"),
        category: textAt(subtotal, "TaxCategory", "ID"),
        taxableAmount: bandAmount(subtotal, "TaxableAmount"),
        taxAmount: bandAmount(subtotal, "TaxAmount"),
        exemptionReason: textAt(subtotal, "TaxCategory", "TaxExemptionReason"),
      }));
    }),
    totals: {
      lineNetTotal: amount(total, "LineExtensionAmount"),
      allowanceTotal: amount(total, "AllowanceTotalAmount"),
      chargeTotal: amount(total, "ChargeTotalAmount"),
      netAmount: amount(total, "TaxExclusiveAmount"),
      taxAmount: amountInCurrency(
        taxTotals.flatMap((taxTotal) => basic.all(taxTotal, "TaxAmount")),
        currency,
      ),
      grossAmount: amount(total, "TaxInclusiveAmount"),
      prepaidAmount: amount(total, "PrepaidAmount"),
      payableAmount: amount(total, "PayableAmount"),
    },
    payments,
    notes: statedValues(
      [
        ...childrenOf(root, "Note"),
        ...childrenOf(root, "PaymentTerms").flatMap((terms) =>
          childrenOf(terms, "Note"),
        ),
      ].map(textOf),
    ),
  };
  return {
    version: textAt(root, "CustomizationID") ?? textAt(root, "UBLVersionID"),
    invoices: [invoice],
    embedded: childrenOf(root, "AdditionalDocumentReference").flatMap(
      (reference): EmbeddedInvoiceFile[] => {
        const object = at(
          reference,
          "Attachment",
          "EmbeddedDocumentBinaryObject",
        );
        const base64 = object?.text ?? "";
        if (base64.trim() === "") {
          return [];
        }
        return [
          {
            fileName:
              invoiceAttribute(object, "filename") ??
              textAt(reference, "ID") ??
              "attachment",
            description:
              textAt(reference, "DocumentDescription") ??
              textAt(reference, "ID"),
            base64,
          },
        ];
      },
    ),
  };
};
