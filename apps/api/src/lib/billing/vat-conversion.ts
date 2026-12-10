import { INVOICE_COUNTRY_PROFILES, invoiceCountryOf } from "@stll/invoicing";

type VatConversionInput = {
  /** The seller profile's country; a seller without one converts nothing. */
  country: string | null;
  vatId: string | null;
  currency: string;
  /** Whether any line of the document carries VAT. */
  statesVat: boolean;
};

/**
 * The seller's home VAT currency when a document states VAT in another
 * currency, so issuing it needs the official exchange rate; null when it
 * needs none.
 */
export const vatConversionCurrency = ({
  country,
  vatId,
  currency,
  statesVat,
}: VatConversionInput) => {
  if (!country || !statesVat) {
    return null;
  }
  const { vatCurrency } =
    INVOICE_COUNTRY_PROFILES[invoiceCountryOf({ country, vatId })];
  return vatCurrency === null || vatCurrency === currency ? null : vatCurrency;
};

/**
 * Whether a credit note with these facts can be issued. CZ § 42 and PL
 * art. 31b prescribe correction-specific exchange rates, so a credit note
 * that states VAT in a foreign currency is refused at issue; a correction
 * reads the same rule before it creates one.
 */
export const creditNoteIssuable = (input: VatConversionInput) =>
  vatConversionCurrency(input) === null;
