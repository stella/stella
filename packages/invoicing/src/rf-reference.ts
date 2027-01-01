import { Result } from "better-result";

import { invalidInput, type InvoicingResult } from "./errors";
import { variableSymbolOf } from "./exports/record";

// ISO 11649 structured creditor reference ("RF" + 2 check digits + 1..21
// alphanumeric characters, ISO 7064 Mod 97-10).

const RF_PREFIX = "RF";
const RF_MAX_BODY_LENGTH = 21;
const RF_BODY_PATTERN = /^[A-Z0-9]{1,21}$/u;
const RF_FULL_PATTERN = /^RF\d{2}[A-Z0-9]{1,21}$/u;
const RF_SOURCE_PATTERN = /^[A-Za-z0-9\s\-/.:_]*$/u;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

const digitValue = (value: string, index: number): number =>
  (value.codePointAt(index) ?? 48) - 48;

const mod97 = (value: string): number => {
  let remainder = 0;
  for (const character of value) {
    const digits = /\d/u.test(character)
      ? character
      : String(ALPHABET.indexOf(character) + 10);
    for (const digit of digits) {
      remainder = (remainder * 10 + digitValue(digit, 0)) % 97;
    }
  }
  return remainder;
};

/**
 * Generates an ISO 11649 `RF` creditor reference from a 1–21 character
 * alphanumeric reference body (whitespace is stripped and letters uppercased).
 */
export const generateRfReference = (body: string): InvoicingResult<string> => {
  const normalized = body.replaceAll(/\s/gu, "").toUpperCase();
  if (!RF_BODY_PATTERN.test(normalized)) {
    return invalidInput(
      "RF reference body must contain 1 to 21 ASCII letters or digits",
    );
  }
  const remainder = mod97(`${normalized}${RF_PREFIX}00`);
  const checkDigits = String(98 - remainder).padStart(2, "0");
  return Result.ok(`${RF_PREFIX}${checkDigits}${normalized}`);
};

/**
 * Strips whitespace, uppercases, and validates an ISO 11649 `RF` creditor
 * reference (length 5–25 and ISO 7064 Mod 97-10 checksum).
 */
export const parseRfReference = (value: string): InvoicingResult<string> => {
  const normalized = value.replaceAll(/\s/gu, "").toUpperCase();
  if (!RF_FULL_PATTERN.test(normalized)) {
    return invalidInput(
      "RF reference must start with RF followed by 2 check digits and 1 to 21 alphanumeric characters",
    );
  }
  const checkDigits =
    digitValue(normalized, 2) * 10 + digitValue(normalized, 3);
  if (checkDigits < 2 || checkDigits > 98) {
    return invalidInput("RF reference check digits must be between 02 and 98");
  }
  const rearranged = `${normalized.slice(4)}${normalized.slice(0, 4)}`;
  if (mod97(rearranged) !== 1) {
    return invalidInput("RF reference checksum is invalid");
  }
  return Result.ok(normalized);
};

/** Returns the canonical RF reference, or null when format or checksum is invalid. */
export const normalizeRfReference = (value: string): string | null => {
  const parsed = parseRfReference(value);
  return parsed.isOk() ? parsed.value : null;
};

/** Formats a canonical RF reference into 4-character groups for display/print. */
export const formatRfReference = (reference: string): string =>
  reference
    .replaceAll(/\s/gu, "")
    .toUpperCase()
    .replace(/(.{4})(?=.)/gu, "$1 ");

export type RfReferenceFromInvoiceInput = {
  /** Invoice number; non-alphanumeric punctuation (e.g. `-`, `/`, `.`) is removed. */
  invoiceNumber: string;
  /**
   * Optional per-seller alphanumeric scope prefix (e.g. when multiple sellers
   * share overlapping invoice number sequences and settle into a shared view).
   */
  sellerPrefix?: string | null;
};

/**
 * Derives an ISO 11649 `RF` creditor reference from an invoice number by
 * stripping ASCII separator punctuation (`-`, `/`, `.`, `_`, `:`, whitespace)
 * and uppercasing. Refuses non-ASCII characters, unsupported symbols, empty
 * bodies, or bodies exceeding the 21-character ISO 11649 limit rather than
 * silently dropping or truncating characters.
 */
export const rfReferenceFromInvoiceNumber = ({
  invoiceNumber,
  sellerPrefix,
}: RfReferenceFromInvoiceInput): InvoicingResult<string> => {
  const prefix = sellerPrefix ?? "";
  if (
    !RF_SOURCE_PATTERN.test(prefix) ||
    !RF_SOURCE_PATTERN.test(invoiceNumber)
  ) {
    return invalidInput(
      "RF reference source must contain only ASCII letters, digits, and standard separators (-, /, ., _, :)",
    );
  }
  const cleanPrefix = prefix.replaceAll(/[\s\-/.:_]/gu, "").toUpperCase();
  const cleanNumber = invoiceNumber
    .replaceAll(/[\s\-/.:_]/gu, "")
    .toUpperCase();
  if (cleanNumber.length === 0) {
    return invalidInput(
      "Invoice number must contain at least one letter or digit to build an RF reference",
    );
  }
  const combined = `${cleanPrefix}${cleanNumber}`;
  if (combined.length > RF_MAX_BODY_LENGTH) {
    return invalidInput(
      `RF reference body exceeds the ${String(RF_MAX_BODY_LENGTH)}-character ISO 11649 limit`,
    );
  }
  return generateRfReference(combined);
};

export type PaymentReference =
  | { kind: "variable_symbol"; value: string }
  | { kind: "rf_reference"; value: string }
  | { kind: "unstructured"; value: string };

export type ResolvePaymentReferenceInput = {
  invoiceNumber: string;
  reference: string | null;
  transferScheme: "spayd" | "pay_by_square" | "zbp" | "epc" | null;
  sellerPrefix?: string | null;
};

/**
 * Resolves the canonical payment reference for an invoice while preserving
 * coexistence between domestic variable symbols (CZ/SK) and ISO 11649 `RF`
 * creditor references (SEPA / international):
 *
 * 1. If the invoice's explicit `reference` is already a valid `RF` reference,
 *    keep it as `rf_reference` for SEPA/international schemes; for CZ/SK
 *    domestic schemes (`spayd`, `pay_by_square`), prefer a numeric variable
 *    symbol when one can be derived so domestic bank matching keeps working.
 * 2. For `spayd` / `pay_by_square`, use `variableSymbolOf` when available.
 * 3. For `epc` (SEPA EUR), derive an `RF` reference from the invoice number
 *    when it fits ISO 11649 (1–21 alphanumeric characters).
 * 4. Otherwise fall back to the unstructured reference or invoice number.
 */
export const resolvePaymentReference = ({
  invoiceNumber,
  reference,
  transferScheme,
  sellerPrefix,
}: ResolvePaymentReferenceInput): PaymentReference => {
  const explicitRf =
    reference === null ? null : normalizeRfReference(reference);

  if (transferScheme === "spayd" || transferScheme === "pay_by_square") {
    const vs = variableSymbolOf({ number: invoiceNumber, reference });
    if (vs !== null) {
      return { kind: "variable_symbol", value: vs };
    }
    if (explicitRf !== null) {
      return { kind: "rf_reference", value: explicitRf };
    }
  }

  if (explicitRf !== null) {
    return { kind: "rf_reference", value: explicitRf };
  }

  if (transferScheme === "epc") {
    const derived = rfReferenceFromInvoiceNumber({
      invoiceNumber,
      ...(sellerPrefix === undefined ? {} : { sellerPrefix }),
    });
    if (derived.isOk()) {
      return { kind: "rf_reference", value: derived.value };
    }
  }

  const trimmedReference = reference?.trim() ?? "";
  return {
    kind: "unstructured",
    value: trimmedReference !== "" ? trimmedReference : invoiceNumber,
  };
};
