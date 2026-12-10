import {
  INVOICE_COUNTRY_PROFILES,
  invoiceCountryOf,
  type VatRateCountry,
} from "@stll/invoicing";

type VatConversionInput = {
  /** The seller profile's country; a seller without one converts nothing. */
  country: string | null;
  vatId: string | null;
  currency: string;
  /** Whether any line of the document carries VAT. */
  statesVat: boolean;
};

/** A document that states VAT in a currency other than its seller's home VAT currency. */
type VatConversion = {
  sellerCountry: string;
  country: VatRateCountry;
  vatCurrency: string;
};

/**
 * The conversion issuing a document needs: the official exchange rate from
 * its currency to the seller's home VAT currency. Null when it needs none.
 */
export const vatConversionOf = ({
  country: sellerCountry,
  vatId,
  currency,
  statesVat,
}: VatConversionInput): VatConversion | null => {
  if (!sellerCountry || !statesVat) {
    return null;
  }
  const country = invoiceCountryOf({ country: sellerCountry, vatId });
  // Only the EU profile has no home VAT currency.
  if (country === "EU") {
    return null;
  }
  const { vatCurrency } = INVOICE_COUNTRY_PROFILES[country];
  return vatCurrency === currency
    ? null
    : { sellerCountry, country, vatCurrency };
};

/**
 * Whether a credit note with these facts can be issued. CZ § 42 and PL
 * art. 31b prescribe correction-specific exchange rates, so a credit note
 * that states VAT in a foreign currency is refused at issue; a correction
 * reads the same rule before it creates one.
 */
export const creditNoteIssuable = (input: VatConversionInput) =>
  vatConversionOf(input) === null;
