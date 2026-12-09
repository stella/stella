import { Result } from "better-result";

import type { CentsAmount } from "@stll/money";
import { normalizeUnicode } from "@stll/text-normalize";

import { invalidInput, type InvoicingResult } from "./errors";
import { parsePaymentAccount } from "./payment-fields";
import type { InvoiceDocumentType } from "./types";

// The European Payments Council's QR code for a SEPA credit transfer
// (EPC069-12): LF-separated lines (service tag, version, character set,
// identification, BIC, payee name, IBAN, amount, purpose, structured
// reference, remittance text, information), ending at the last used line.
// Error correction level M only. Version 001 carries a BIC; version 002 may
// omit it, but only for an account inside the EEA.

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
  return (
    EEA_IBAN_COUNTRIES.has(country) || NON_EEA_SEPA_IBAN_COUNTRIES.has(country)
  );
};

export type EpcQrPaymentInput = {
  documentType: InvoiceDocumentType;
  iban: string;
  bic: string | null;
  amountMinor: CentsAmount;
  currency: string;
  beneficiaryName: string;
  /** Unstructured remittance text, such as the invoice number. */
  remittance: string | null;
};

export type EpcQrPaymentResult =
  | { status: "payable"; payload: string }
  | {
      status: "not_payable";
      reason: "credit_note" | "not_eur" | "not_sepa" | "bic_required";
    };

const SERVICE_TAG = "BCD";
const UTF8_CHARACTER_SET = "1";
const CREDIT_TRANSFER = "SCT";
const MAX_NAME_LENGTH = 70;
const MAX_REMITTANCE_LENGTH = 140;
const MAX_PAYLOAD_BYTES = 331;
const encoder = new TextEncoder();
const BIC_PATTERN = /^[A-Z]{6}[A-Z\d]{2}(?:[A-Z\d]{3})?$/u;

export const buildEpcQrPaymentPayload = ({
  documentType,
  iban,
  bic,
  amountMinor,
  currency,
  beneficiaryName,
  remittance,
}: EpcQrPaymentInput): InvoicingResult<EpcQrPaymentResult> => {
  if (documentType === "credit_note") {
    return Result.ok({ status: "not_payable", reason: "credit_note" });
  }
  const account = parsePaymentAccount({ iban, amountMinor, currency });
  if (account.isErr()) {
    return Result.err(account.error);
  }
  if (account.value.currency !== "EUR") {
    return Result.ok({ status: "not_payable", reason: "not_eur" });
  }
  if (!isSepaIban(account.value.iban)) {
    return Result.ok({ status: "not_payable", reason: "not_sepa" });
  }
  const normalizedBic = bic?.replaceAll(/\s/gu, "").toUpperCase() ?? null;
  if (normalizedBic !== null && !BIC_PATTERN.test(normalizedBic)) {
    return invalidInput("EPC QR payment requires a valid BIC");
  }
  if (
    normalizedBic === null &&
    !EEA_IBAN_COUNTRIES.has(account.value.iban.slice(0, 2))
  ) {
    return Result.ok({ status: "not_payable", reason: "bic_required" });
  }
  const name = fieldText(beneficiaryName, MAX_NAME_LENGTH);
  if (!name) {
    return invalidInput("EPC QR payment requires a payee name");
  }
  const lines = [
    SERVICE_TAG,
    normalizedBic === null ? "002" : "001",
    UTF8_CHARACTER_SET,
    CREDIT_TRANSFER,
    normalizedBic ?? "",
    name,
    account.value.iban,
    `EUR${trimFraction(account.value.amount)}`,
  ];
  if (remittance !== null) {
    // Multi-byte names and text can outgrow the standard's byte budget; the
    // remittance text gives way first.
    const used = encoder.encode(`${lines.join("\n")}\n\n\n`).length;
    const text = fitBytes(
      fieldText(remittance, MAX_REMITTANCE_LENGTH),
      MAX_PAYLOAD_BYTES - used,
    );
    if (text) {
      lines.push("", "", text);
    }
  }
  return Result.ok({ status: "payable", payload: lines.join("\n") });
};

const fitBytes = (text: string, maxBytes: number): string => {
  const characters = Array.from(text);
  while (encoder.encode(characters.join("")).length > maxBytes) {
    characters.pop();
  }
  return characters.join("").trim();
};

/** `1.00` as `1`, `12.30` as `12.3`: the standard drops trailing zeros. */
const trimFraction = (amount: string): string => {
  const point = amount.indexOf(".");
  if (point === -1) {
    return amount;
  }
  let end = amount.length;
  while (end > point + 1 && amount[end - 1] === "0") {
    end -= 1;
  }
  return amount.slice(0, end === point + 1 ? point : end);
};

/** One line of free text: line breaks fold to spaces, within the limit. */
const fieldText = (value: string, maxLength: number): string =>
  Array.from(normalizeUnicode(value, "NFKC").replaceAll(/\s+/gu, " ").trim())
    .slice(0, maxLength)
    .join("")
    .trim();
