import { INVOICE_CLIENT_ADDRESS_CHANGES_VAT_CODE } from "@stll/api-contract/billing";
import type { InvoiceIssueBlockerCode } from "@stll/api-contract/billing";

import type { TranslationKey } from "@/i18n/types";

/** Why an invoice is not issued: a blocker, which the composer knows ahead, or
 *  what only issuing a stored draft finds. */
export type InvoiceIssueRefusalCode =
  InvoiceIssueBlockerCode | typeof INVOICE_CLIENT_ADDRESS_CHANGES_VAT_CODE;

/**
 * What each refusal to issue tells a person. The refusal toast and the composer
 * read the same entry; total over the codes, so a new requirement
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
  invoice_line_vat_outdated: "errors.apiCodes.invoiceLineVatOutdated",
  invoice_exemption_reason_missing:
    "errors.apiCodes.invoiceExemptionReasonMissing",
  [INVOICE_CLIENT_ADDRESS_CHANGES_VAT_CODE]:
    "errors.apiCodes.invoiceClientAddressChangesVat",
} as const satisfies Record<InvoiceIssueRefusalCode, TranslationKey>;

export const isInvoiceIssueRefusalCode = (
  code: string | undefined,
): code is InvoiceIssueRefusalCode =>
  code !== undefined && Object.hasOwn(INVOICE_ISSUE_ERROR_KEYS, code);

/**
 * Where a blocker is fixed: an organization settings page, the client contact
 * the buyer is copied from, that client's address asked for on the spot, a
 * field of the invoice being composed, or the stored draft itself, whose VAT is
 * calculated again.
 */
export type InvoiceIssueFix =
  | {
      type: "settings";
      to:
        | "/settings/organization/billing"
        | "/settings/organization/number-series";
      labelKey: TranslationKey;
    }
  | {
      type: "client_contact";
      need: "name" | "vat_id";
      labelKey: TranslationKey;
    }
  | { type: "client_address"; labelKey: TranslationKey }
  | {
      type: "invoice_field";
      field: "taxable_supply_date" | "original" | "exemption_reason";
      labelKey: TranslationKey;
    }
  | { type: "recalculate_vat"; labelKey: TranslationKey };

const SELLER_FIX = {
  type: "settings",
  to: "/settings/organization/billing",
  labelKey: "billing.sellerProfiles.edit",
} as const satisfies InvoiceIssueFix;

const BUYER_FIX = {
  type: "client_contact",
  labelKey: "contacts.editContact",
} as const;

const ADDRESS_FIX = {
  type: "client_address",
  labelKey: "contacts.communication.addAddress",
} as const satisfies InvoiceIssueFix;

const INVOICE_FIX = {
  type: "invoice_field",
  labelKey: "common.details",
} as const;

/** Total over the codes, so a new one cannot ship without its fix. */
export const INVOICE_ISSUE_FIXES: Record<
  InvoiceIssueRefusalCode,
  InvoiceIssueFix
> = {
  invoice_seller_profile_missing: {
    type: "settings",
    to: "/settings/organization/billing",
    labelKey: "admin.billingProfiles",
  },
  invoice_number_series_missing: {
    type: "settings",
    to: "/settings/organization/number-series",
    labelKey: "billing.numberSeries.title",
  },
  invoice_seller_name_missing: SELLER_FIX,
  invoice_seller_address_missing: SELLER_FIX,
  invoice_seller_registration_id_missing: SELLER_FIX,
  invoice_seller_tax_id_missing: SELLER_FIX,
  invoice_seller_vat_id_missing: SELLER_FIX,
  invoice_seller_register_entry_missing: SELLER_FIX,
  invoice_buyer_name_missing: { ...BUYER_FIX, need: "name" },
  invoice_buyer_address_missing: ADDRESS_FIX,
  [INVOICE_CLIENT_ADDRESS_CHANGES_VAT_CODE]: ADDRESS_FIX,
  invoice_buyer_vat_id_missing: { ...BUYER_FIX, need: "vat_id" },
  invoice_taxable_supply_date_missing: {
    ...INVOICE_FIX,
    field: "taxable_supply_date",
  },
  invoice_original_missing: { ...INVOICE_FIX, field: "original" },
  invoice_exemption_reason_missing: {
    ...INVOICE_FIX,
    field: "exemption_reason",
  },
  invoice_line_vat_outdated: {
    type: "recalculate_vat",
    labelKey: "billing.invoices.recalculateVat",
  },
};
