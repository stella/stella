import { panic } from "better-result";

import type { SettlementAccountCoordinates } from "./payment-fields";

const EEA_IBAN_COUNTRIES = new Set([
  "AT",
  "BE",
  "BG",
  "CY",
  "CZ",
  "DE",
  "DK",
  "EE",
  "ES",
  "FI",
  "FR",
  "GR",
  "HR",
  "HU",
  "IE",
  "IS",
  "IT",
  "LI",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "NO",
  "PL",
  "PT",
  "RO",
  "SE",
  "SI",
  "SK",
]);

// SEPA scheme members outside the EEA, by IBAN prefix. Crown dependencies
// bank with GB IBANs.
const NON_EEA_SEPA_IBAN_COUNTRIES = new Set([
  "AD",
  "AL",
  "CH",
  "GB",
  "GI",
  "MC",
  "MD",
  "ME",
  "MK",
  "RS",
  "SM",
  "VA",
]);

/** Whether an IBAN's country takes part in the SEPA credit transfer scheme. */
export const isSepaIban = (iban: string): boolean => {
  const country = iban.slice(0, 2).toUpperCase();
  return isEeaIban(iban) || NON_EEA_SEPA_IBAN_COUNTRIES.has(country);
};

export const isEeaIban = (iban: string): boolean =>
  EEA_IBAN_COUNTRIES.has(iban.slice(0, 2).toUpperCase());

/** Select the transfer convention from a validated account, independent of the invoice language. */
export const invoiceTransferScheme = ({
  iban,
  currency,
}: {
  iban: string;
  currency: string;
}) => {
  const country = iban.slice(0, 2).toUpperCase();
  if (country === "SK") {
    return "pay_by_square";
  }
  if (country === "CZ") {
    return "spayd";
  }
  if (country === "PL" && currency.toUpperCase() === "PLN") {
    return "zbp";
  }
  return currency.toUpperCase() === "EUR" && isSepaIban(iban) ? "epc" : null;
};

/** Select the QR transfer convention from structured settlement coordinates. */
export const settlementAccountTransferScheme = ({
  coordinates,
  currency,
}: {
  coordinates: SettlementAccountCoordinates;
  currency: string;
}) => {
  switch (coordinates.scheme) {
    case "iban":
      return invoiceTransferScheme({ iban: coordinates.iban, currency });
    case "uk_domestic":
    case "us_domestic":
      return null;
    default: {
      coordinates satisfies never;
      return panic("Unknown settlement account scheme");
    }
  }
};
