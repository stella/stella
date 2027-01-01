import { panic, Result } from "better-result";

import {
  SETTLEMENT_ACCOUNT_SCHEMES,
  type SettlementAccountScheme,
  US_BANK_ACCOUNT_TYPES,
  type UsBankAccountType,
} from "@stll/api-contract/billing";
import { cents, type CentsAmount, currencyMinorUnitDigits } from "@stll/money";

import { invalidInput, type InvoicingResult } from "./errors";
import { czSkDomesticToIban, normalizeCzSkCountry, parseIban } from "./iban";

// Validation shared by every payment QR standard (qr-payment.ts,
// pay-by-square.ts): one amount, currency, account, symbol and date rule set.

export {
  SETTLEMENT_ACCOUNT_SCHEMES,
  type SettlementAccountScheme,
  US_BANK_ACCOUNT_TYPES,
  type UsBankAccountType,
};

export type IbanSettlementAccountCoordinates = {
  scheme: "iban";
  /** Canonical normalized IBAN (uppercase, no whitespace). */
  iban: string;
  /** Optional 8- or 11-character uppercase BIC/SWIFT code. */
  bic?: string | null | undefined;
  /** Optional domestic account number (e.g. `19-2000145399/0800`). */
  accountNumber?: string | null | undefined;
};

export type UkDomesticSettlementAccountCoordinates = {
  scheme: "uk_domestic";
  /** 6-digit UK sort code, normalized without hyphens. */
  sortCode: string;
  /** 8-digit UK account number. */
  accountNumber: string;
  /** Optional 8- or 11-character uppercase BIC/SWIFT code. */
  bic?: string | null | undefined;
};

export type UsDomesticSettlementAccountCoordinates = {
  scheme: "us_domestic";
  /** 9-digit ABA routing transit number. */
  routingNumber: string;
  /** 4- to 17-digit US account number. */
  accountNumber: string;
  /** Checking or savings account. */
  accountType: UsBankAccountType;
  /** Optional 8- or 11-character uppercase BIC/SWIFT code. */
  bic?: string | null | undefined;
};

export type SettlementAccountCoordinates =
  | IbanSettlementAccountCoordinates
  | UkDomesticSettlementAccountCoordinates
  | UsDomesticSettlementAccountCoordinates;

const BIC_PATTERN = /^[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/u;
const UK_SORT_CODE_PATTERN = /^\d{6}$/u;
const UK_ACCOUNT_NUMBER_PATTERN = /^\d{8}$/u;
const US_ROUTING_NUMBER_PATTERN = /^\d{9}$/u;
const US_ACCOUNT_NUMBER_PATTERN = /^\d{4,17}$/u;

/** Strips whitespace, uppercases, and validates an 8- or 11-character BIC/SWIFT code. */
export const parseBic = (value: string): InvoicingResult<string> => {
  const normalized = value.replaceAll(/\s/gu, "").toUpperCase();
  if (!BIC_PATTERN.test(normalized)) {
    return invalidInput("BIC must be 8 or 11 alphanumeric characters");
  }
  return Result.ok(normalized);
};

/** Strips spaces and hyphens and validates a 6-digit UK sort code. */
export const parseUkSortCode = (value: string): InvoicingResult<string> => {
  const normalized = value.replaceAll(/[\s-]/gu, "");
  if (!UK_SORT_CODE_PATTERN.test(normalized)) {
    return invalidInput("UK sort code must contain 6 digits");
  }
  return Result.ok(normalized);
};

/** Formats a 6-digit UK sort code as `XX-XX-XX`. */
export const formatUkSortCode = (sortCode: string): string =>
  UK_SORT_CODE_PATTERN.test(sortCode)
    ? `${sortCode.slice(0, 2)}-${sortCode.slice(2, 4)}-${sortCode.slice(4, 6)}`
    : sortCode;

/** Strips spaces and hyphens and validates an 8-digit UK account number. */
export const parseUkAccountNumber = (
  value: string,
): InvoicingResult<string> => {
  const normalized = value.replaceAll(/[\s-]/gu, "");
  if (!UK_ACCOUNT_NUMBER_PATTERN.test(normalized)) {
    return invalidInput("UK account number must contain 8 digits");
  }
  return Result.ok(normalized);
};

/** Strips spaces and hyphens and validates a 9-digit ABA routing number and checksum. */
export const parseUsRoutingNumber = (
  value: string,
): InvoicingResult<string> => {
  const normalized = value.replaceAll(/[\s-]/gu, "");
  if (
    !US_ROUTING_NUMBER_PATTERN.test(normalized) ||
    normalized === "000000000"
  ) {
    return invalidInput("US routing number must contain 9 digits");
  }
  const [d0, d1, d2, d3, d4, d5, d6, d7, d8] = Array.from(normalized, Number);
  if (
    d0 === undefined ||
    d1 === undefined ||
    d2 === undefined ||
    d3 === undefined ||
    d4 === undefined ||
    d5 === undefined ||
    d6 === undefined ||
    d7 === undefined ||
    d8 === undefined
  ) {
    return invalidInput("US routing number must contain 9 digits");
  }
  const checksum = 3 * (d0 + d3 + d6) + 7 * (d1 + d4 + d7) + (d2 + d5 + d8);
  if (checksum % 10 !== 0) {
    return invalidInput("US routing number checksum is invalid");
  }
  return Result.ok(normalized);
};

/** Strips spaces and hyphens and validates a 4- to 17-digit US account number. */
export const parseUsAccountNumber = (
  value: string,
): InvoicingResult<string> => {
  const normalized = value.replaceAll(/[\s-]/gu, "");
  if (!US_ACCOUNT_NUMBER_PATTERN.test(normalized)) {
    return invalidInput("US account number must contain 4 to 17 digits");
  }
  return Result.ok(normalized);
};

const parseOptionalBic = (
  bic: string | null | undefined,
): InvoicingResult<string | null> => {
  if (bic === undefined || bic === null || bic.trim() === "") {
    return Result.ok(null);
  }
  return parseBic(bic);
};

const normalizeOptionalText = (
  value: string | null | undefined,
): string | null => {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
};

export type ParseSettlementAccountCoordinatesOptions = {
  /** Optional seller ISO country code (enables CZ/SK domestic account conversion). */
  country?: string | null | undefined;
};

/** Validates and normalizes discriminated operating settlement account coordinates. */
export const parseSettlementAccountCoordinates = (
  coordinates: SettlementAccountCoordinates,
  options?: ParseSettlementAccountCoordinatesOptions,
): InvoicingResult<SettlementAccountCoordinates> => {
  switch (coordinates.scheme) {
    case "iban": {
      const country = normalizeCzSkCountry(options?.country);
      const trimmedIban = coordinates.iban.trim();
      const trimmedAccountNumber = normalizeOptionalText(
        coordinates.accountNumber,
      );
      let iban: InvoicingResult<string>;
      let accountNumber = trimmedAccountNumber;
      if (trimmedIban !== "") {
        const directIban = parseIban(trimmedIban);
        if (directIban.isOk()) {
          iban = directIban;
        } else if (country !== null) {
          const converted = czSkDomesticToIban(trimmedIban, country);
          if (converted.isOk()) {
            const compactIbanDomestic = trimmedIban.replaceAll(/\s/gu, "");
            if (trimmedAccountNumber !== null) {
              const convertedAccountNumber = czSkDomesticToIban(
                trimmedAccountNumber,
                country,
              );
              const compactAccountNumber = trimmedAccountNumber.replaceAll(
                /\s/gu,
                "",
              );
              if (
                (convertedAccountNumber.isOk() &&
                  convertedAccountNumber.value !== converted.value) ||
                (convertedAccountNumber.isErr() &&
                  compactAccountNumber !== compactIbanDomestic)
              ) {
                return invalidInput(
                  "Domestic account number in IBAN field does not match account number",
                );
              }
            }
            iban = converted;
            accountNumber ??= compactIbanDomestic;
          } else {
            iban = directIban;
          }
        } else {
          iban = directIban;
        }
      } else if (trimmedAccountNumber !== null && country !== null) {
        iban = czSkDomesticToIban(trimmedAccountNumber, country);
      } else {
        iban = parseIban(trimmedIban);
      }
      if (iban.isErr()) {
        return Result.err(iban.error);
      }
      const bic = parseOptionalBic(coordinates.bic);
      if (bic.isErr()) {
        return Result.err(bic.error);
      }
      return Result.ok({
        scheme: "iban",
        iban: iban.value,
        bic: bic.value,
        accountNumber,
      });
    }
    case "uk_domestic": {
      const sortCode = parseUkSortCode(coordinates.sortCode);
      if (sortCode.isErr()) {
        return Result.err(sortCode.error);
      }
      const accountNumber = parseUkAccountNumber(coordinates.accountNumber);
      if (accountNumber.isErr()) {
        return Result.err(accountNumber.error);
      }
      const bic = parseOptionalBic(coordinates.bic);
      if (bic.isErr()) {
        return Result.err(bic.error);
      }
      return Result.ok({
        scheme: "uk_domestic",
        sortCode: sortCode.value,
        accountNumber: accountNumber.value,
        bic: bic.value,
      });
    }
    case "us_domestic": {
      const routingNumber = parseUsRoutingNumber(coordinates.routingNumber);
      if (routingNumber.isErr()) {
        return Result.err(routingNumber.error);
      }
      const accountNumber = parseUsAccountNumber(coordinates.accountNumber);
      if (accountNumber.isErr()) {
        return Result.err(accountNumber.error);
      }
      if (!US_BANK_ACCOUNT_TYPES.includes(coordinates.accountType)) {
        return invalidInput("US bank account type must be checking or savings");
      }
      const bic = parseOptionalBic(coordinates.bic);
      if (bic.isErr()) {
        return Result.err(bic.error);
      }
      return Result.ok({
        scheme: "us_domestic",
        routingNumber: routingNumber.value,
        accountNumber: accountNumber.value,
        accountType: coordinates.accountType,
        bic: bic.value,
      });
    }
    default: {
      coordinates satisfies never;
      return panic("Unknown settlement account scheme");
    }
  }
};

/** Compact human-readable identifier for a settlement account. */
export const formatSettlementAccountSummary = (
  coordinates: SettlementAccountCoordinates,
): string => {
  switch (coordinates.scheme) {
    case "iban":
      return coordinates.iban.replace(/(.{4})(?=.)/gu, "$1 ");
    case "uk_domestic":
      return `${formatUkSortCode(coordinates.sortCode)} / ${coordinates.accountNumber}`;
    case "us_domestic":
      return `ABA ${coordinates.routingNumber} / ${coordinates.accountNumber}`;
    default: {
      coordinates satisfies never;
      return panic("Unknown settlement account scheme");
    }
  }
};

export type PaymentAccount = {
  /** Normalized IBAN. */
  iban: string;
  /** Upper-case ISO 4217 code. */
  currency: string;
  /** Decimal amount in major units, e.g. `1234.50`. */
  amount: string;
};

export const parsePaymentAccount = ({
  iban,
  amountMinor,
  currency,
}: {
  iban: string;
  amountMinor: CentsAmount;
  currency: string;
}): InvoicingResult<PaymentAccount> => {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return invalidInput("QR payment amount must be a positive minor amount");
  }

  const normalizedCurrency = currency.toUpperCase();
  if (!Intl.supportedValuesOf("currency").includes(normalizedCurrency)) {
    return invalidInput("QR payment requires an ISO currency code");
  }

  const account = parseIban(iban);
  if (account.isErr()) {
    return invalidInput(
      account.error.message === "IBAN checksum is invalid"
        ? "QR payment requires a valid IBAN checksum"
        : "QR payment requires a valid IBAN",
    );
  }

  return Result.ok({
    iban: account.value,
    currency: normalizedCurrency,
    amount: formatMinorAmount(cents(amountMinor), normalizedCurrency),
  });
};

const formatMinorAmount = (
  amountMinor: CentsAmount,
  currency: string,
): string => {
  const digits = currencyMinorUnitDigits(currency);
  const scale = 10n ** BigInt(digits);
  const amount = BigInt(amountMinor);
  if (digits === 0) {
    return String(amount);
  }
  return `${amount / scale}.${String(amount % scale).padStart(digits, "0")}`;
};

export const validatePaymentSymbol = (
  symbol: string,
  kind: "Variable" | "Constant" | "Specific",
): InvoicingResult<string> => {
  if (!/^\d{1,10}$/u.test(symbol)) {
    return invalidInput(`${kind} symbol must contain 1 to 10 digits`);
  }
  return Result.ok(symbol);
};

/** `YYYY-MM-DD` as `YYYYMMDD`, refusing dates that do not exist. */
export const compactPaymentDate = (date: string): InvoicingResult<string> => {
  const match = /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})$/u.exec(date);
  if (!match?.groups) {
    return invalidInput("QR payment due date must use YYYY-MM-DD");
  }
  const year = Number(match.groups["year"]);
  const month = Number(match.groups["month"]);
  const day = Number(match.groups["day"]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ].at(month - 1);
  if (
    year === 0 ||
    // `at` counts month 00 back to December.
    month === 0 ||
    daysInMonth === undefined ||
    day < 1 ||
    day > daysInMonth
  ) {
    return invalidInput("QR payment due date must be a real calendar date");
  }
  return Result.ok(date.replaceAll("-", ""));
};
