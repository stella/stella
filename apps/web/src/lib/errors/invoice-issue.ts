import { panic } from "better-result";

import type {
  InvoiceIssueBlocker,
  InvoiceIssueBlockerCode,
} from "@stll/api-contract/billing";

import type { TranslationKey } from "@/i18n/types";

/**
 * What each issue blocker tells a person. The refusal toast and the composer
 * read the same entry; total over the blocker codes, so a new requirement
 * cannot ship without its message.
 */
export const INVOICE_ISSUE_ERROR_KEYS = {
  invoice_seller_profile_missing: "errors.apiCodes.invoiceSellerProfileMissing",
  invoice_number_series_missing: "errors.apiCodes.invoiceNumberSeriesMissing",
  invoice_seller_name_missing: "errors.apiCodes.invoiceSellerNameMissing",
  invoice_seller_address_missing: "errors.apiCodes.invoiceSellerAddressMissing",
  invoice_seller_registration_id_missing:
    "errors.apiCodes.invoiceSellerRegistrationIdMissing",
  invoice_seller_tax_id_missing: "errors.apiCodes.invoiceSellerTaxIdMissing",
  invoice_seller_vat_id_missing: "errors.apiCodes.invoiceSellerVatIdMissing",
  invoice_seller_register_entry_missing:
    "errors.apiCodes.invoiceSellerRegisterEntryMissing",
  invoice_buyer_name_missing: "errors.apiCodes.invoiceBuyerNameMissing",
  invoice_buyer_address_missing: "errors.apiCodes.invoiceBuyerAddressMissing",
  invoice_buyer_vat_id_missing: "errors.apiCodes.invoiceBuyerVatIdMissing",
  invoice_taxable_supply_date_missing:
    "errors.apiCodes.invoiceTaxableSupplyDateMissing",
  invoice_original_missing: "errors.apiCodes.invoiceOriginalMissing",
  invoice_exemption_reason_missing:
    "errors.apiCodes.invoiceExemptionReasonMissing",
} as const satisfies Record<InvoiceIssueBlockerCode, TranslationKey>;

/**
 * Where a blocker is fixed: an organization settings page, the client contact
 * the buyer is copied from, that client's address asked for on the spot, or a
 * field of the invoice being composed.
 */
export type InvoiceIssueFix =
  | {
      type: "settings";
      to:
        | "/settings/organization/billing"
        | "/settings/organization/number-series";
      labelKey: TranslationKey;
    }
  | { type: "client_contact"; labelKey: TranslationKey }
  | { type: "client_address"; labelKey: TranslationKey }
  | { type: "invoice_field"; labelKey: TranslationKey };

export const invoiceIssueFixOf = (
  blocker: InvoiceIssueBlocker,
): InvoiceIssueFix => {
  switch (blocker.party) {
    case "settings":
      return blocker.field === "numberSeries"
        ? {
            type: "settings",
            to: "/settings/organization/number-series",
            labelKey: "billing.numberSeries.title",
          }
        : {
            type: "settings",
            to: "/settings/organization/billing",
            labelKey: "admin.billingProfiles",
          };
    case "seller":
      return {
        type: "settings",
        to: "/settings/organization/billing",
        labelKey: "billing.sellerProfiles.edit",
      };
    case "buyer":
      return blocker.field === "address"
        ? {
            type: "client_address",
            labelKey: "contacts.communication.addAddress",
          }
        : { type: "client_contact", labelKey: "contacts.editContact" };
    case "invoice":
      return { type: "invoice_field", labelKey: "common.details" };
    default:
      blocker satisfies never;
      return panic("Unknown invoice issue blocker party");
  }
};
