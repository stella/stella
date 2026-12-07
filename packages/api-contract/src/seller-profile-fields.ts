/** A seller profile's text fields, in the order the profile form shows them. */
export const SELLER_PROFILE_TEXT_FIELDS = [
  "legalName",
  "registrationId",
  "taxId",
  "vatId",
  "registerEntry",
  "barRegistration",
  "addressLine1",
  "addressLine2",
  "city",
  "postalCode",
  "country",
  "email",
  "iban",
  "bic",
  "accountNumber",
  "defaultCurrency",
  "footerNotes",
] as const;

/**
 * The invoice PDF layouts an issuer profile chooses between: one data
 * contract, two typographic treatments.
 */
export const INVOICE_LAYOUTS = ["clarity", "chambers"] as const;
export type InvoiceLayout = (typeof INVOICE_LAYOUTS)[number];
export const DEFAULT_INVOICE_LAYOUT = "clarity" satisfies InvoiceLayout;
