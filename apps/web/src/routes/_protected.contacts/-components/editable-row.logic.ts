import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  CURRENCY_CODE_LENGTH,
  PARTY_IDENTIFIER_MAX_LENGTH,
} from "@stll/api-contract";
import { CONTACT_WRITE_LIMITS } from "@stll/api-contract/limits";
import { parseLocaleMinorUnits } from "@stll/money";

import { majorUnitInput } from "@/components/billing/amount-input.logic";
import type { ContactUpdate } from "@/lib/contacts/mutations";
import type { EditableField } from "@/routes/_protected.contacts/-components/types";

type EditableFieldPolicy =
  | { valueKind: "text"; maxLength: number | null }
  | { valueKind: "nonNegativeInteger"; maximum: number }
  | { valueKind: "money" };

export const EDITABLE_FIELD_POLICY = {
  prefix: {
    valueKind: "text",
    maxLength: CONTACT_WRITE_LIMITS.nameAffixMaxLength,
  },
  firstName: {
    valueKind: "text",
    maxLength: CONTACT_WRITE_LIMITS.namePartMaxLength,
  },
  middleName: {
    valueKind: "text",
    maxLength: CONTACT_WRITE_LIMITS.namePartMaxLength,
  },
  lastName: {
    valueKind: "text",
    maxLength: CONTACT_WRITE_LIMITS.namePartMaxLength,
  },
  suffix: {
    valueKind: "text",
    maxLength: CONTACT_WRITE_LIMITS.nameAffixMaxLength,
  },
  organizationName: {
    valueKind: "text",
    maxLength: CONTACT_WRITE_LIMITS.organizationNameMaxLength,
  },
  displayName: {
    valueKind: "text",
    maxLength: CONTACT_WRITE_LIMITS.displayNameMaxLength,
  },
  notes: { valueKind: "text", maxLength: null },
  registrationNumber: {
    valueKind: "text",
    maxLength: PARTY_IDENTIFIER_MAX_LENGTH,
  },
  taxId: { valueKind: "text", maxLength: PARTY_IDENTIFIER_MAX_LENGTH },
  vatId: { valueKind: "text", maxLength: PARTY_IDENTIFIER_MAX_LENGTH },
  defaultHourlyRate: { valueKind: "money" },
  currency: { valueKind: "text", maxLength: CURRENCY_CODE_LENGTH },
  paymentTermDays: {
    valueKind: "nonNegativeInteger",
    maximum: CONTACT_WRITE_LIMITS.paymentTermDaysMax,
  },
} as const satisfies Record<EditableField, EditableFieldPolicy>;

type NumericEditableField = {
  [
    Field in EditableField
  ]: (typeof EDITABLE_FIELD_POLICY)[Field]["valueKind"] extends "nonNegativeInteger"
    ? Field
    : never;
}[EditableField];

type TextEditableField = {
  [
    Field in EditableField
  ]: (typeof EDITABLE_FIELD_POLICY)[Field]["valueKind"] extends "text"
    ? Field
    : never;
}[EditableField];

export const isNumericEditableField = (
  field: EditableField,
): field is NumericEditableField =>
  EDITABLE_FIELD_POLICY[field].valueKind === "nonNegativeInteger";

export const getEditableFieldInputAttributes = (field: EditableField) => {
  const { valueKind } = EDITABLE_FIELD_POLICY[field];
  switch (valueKind) {
    case "money":
      return { type: "text", inputMode: "decimal" } as const;
    case "nonNegativeInteger":
      return { type: "text", inputMode: "numeric" } as const;
    case "text":
      return { type: "text" } as const;
    default:
      valueKind satisfies never;
      return panic(`Unhandled input kind: ${String(valueKind)}`);
  }
};

type NumericContactPayload = { paymentTermDays: number | null };

type NumericContactPayloadResult =
  { status: "valid"; payload: NumericContactPayload } | { status: "invalid" };

const NUMERIC_PAYLOAD_BUILDERS = {
  paymentTermDays: (value) => ({ paymentTermDays: value }),
} as const satisfies Record<
  NumericEditableField,
  (value: number | null) => NumericContactPayload
>;

const buildNumericPayload = (
  field: NumericEditableField,
  value: number | null,
): NumericContactPayload => NUMERIC_PAYLOAD_BUILDERS[field](value);

export const buildNumericContactPayload = (
  field: NumericEditableField,
  trimmedInput: string,
): NumericContactPayloadResult => {
  if (trimmedInput === "") {
    return {
      status: "valid",
      payload: buildNumericPayload(field, null),
    };
  }

  const policy = EDITABLE_FIELD_POLICY[field];
  const value = parseIntegerToken(trimmedInput, {
    sign: "unsigned",
    max: policy.maximum,
  }).unwrapOr(null);
  if (value === null) {
    return { status: "invalid" };
  }

  return {
    status: "valid",
    payload: buildNumericPayload(field, value),
  };
};

// Without a currency there is no unit scale for displaying or setting a rate.
export const contactRateInput = (
  amount: number | null,
  currency: string | null,
  locale: string,
): string | null =>
  amount === null || !currency
    ? null
    : majorUnitInput(amount, currency, locale);

type ContactRatePayloadOptions = {
  trimmedInput: string;
  currency: string | null;
  locale: string;
};

export const buildContactRatePayload = ({
  trimmedInput,
  currency,
  locale,
}: ContactRatePayloadOptions) => {
  if (trimmedInput === "") {
    return { status: "valid", payload: { defaultHourlyRate: null } } as const;
  }
  if (!currency || trimmedInput.startsWith("-")) {
    return { status: "invalid" } as const;
  }
  const amount = parseLocaleMinorUnits({
    amount: trimmedInput,
    currency,
    locale,
  });
  if (amount.isErr() || amount.value < 0) {
    return { status: "invalid" } as const;
  }
  return {
    status: "valid",
    payload: { defaultHourlyRate: amount.value },
  } as const;
};

type DraftAsStoredOptions = {
  field: EditableField;
  draft: string;
  currency: string | null;
  locale: string;
};

/** The draft as the row would show it once stored; one that cannot be read
 *  stays as typed. */
export const draftAsStored = ({
  field,
  draft,
  currency,
  locale,
}: DraftAsStoredOptions): string => {
  const trimmedInput = draft.trim();
  if (field === "defaultHourlyRate") {
    const rate = buildContactRatePayload({ trimmedInput, currency, locale });
    return rate.status === "invalid"
      ? trimmedInput
      : (contactRateInput(rate.payload.defaultHourlyRate, currency, locale) ??
          "");
  }
  if (isNumericEditableField(field)) {
    const number = buildNumericContactPayload(field, trimmedInput);
    return number.status === "invalid"
      ? trimmedInput
      : (number.payload[field]?.toString() ?? "");
  }
  return trimmedInput;
};

export const buildTextContactPayload = (
  field: TextEditableField,
  value: string,
): ContactUpdate => {
  switch (field) {
    case "currency":
      return { currency: value || null };
    case "displayName":
      return { displayName: value };
    case "firstName":
      return { firstName: value || null };
    case "lastName":
      return { lastName: value || null };
    case "middleName":
      return { middleName: value || null };
    case "notes":
      return { notes: value || null };
    case "organizationName":
      return { organizationName: value || null };
    case "prefix":
      return { prefix: value || null };
    case "registrationNumber":
      return { registrationNumber: value || null };
    case "suffix":
      return { suffix: value || null };
    case "taxId":
      return { taxId: value || null };
    case "vatId":
      return { vatId: value || null };
    default:
      field satisfies never;
      return panic(`Unhandled field: ${String(field)}`);
  }
};
