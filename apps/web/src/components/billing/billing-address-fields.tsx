import { useId } from "react";

import { useTranslations } from "use-intl";

import type { ContactBillingAddress } from "@stll/api-contract/contact-write";
import {
  BILLING_ADDRESS_FIELDS,
  INVOICE_ADDRESS_FIELDS,
  invoiceAddressOf,
  missingInvoiceAddressFields,
} from "@stll/api-contract/invoice-address";
import type { BillingAddressField } from "@stll/api-contract/invoice-address";
import { CONTACT_WRITE_LIMITS } from "@stll/api-contract/limits";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Input } from "@stll/ui/input";

import type { TranslationKey } from "@/i18n/types";
import { INVOICE_ISSUE_ERROR_KEYS } from "@/lib/errors/invoice-issue";

/** What each part of an address is called wherever an invoice's parties are
 *  edited, in the words the refusal to issue uses. */
export const BILLING_ADDRESS_LABELS = {
  line1: "contacts.fields.billingAddressLine1",
  line2: "contacts.fields.billingAddressLine2",
  city: "contacts.fields.billingAddressCity",
  postalCode: "contacts.fields.billingAddressPostalCode",
  state: "contacts.fields.billingAddressState",
  country: "common.country",
} as const satisfies Record<BillingAddressField, TranslationKey>;

// Compile-time guard: every part the API stores has a field.
true satisfies Exclude<
  BillingAddressField,
  (typeof BILLING_ADDRESS_FIELDS)[number]
> extends never
  ? true
  : never;

const REQUIRED_FIELDS: ReadonlySet<BillingAddressField> = new Set(
  INVOICE_ADDRESS_FIELDS,
);

export type BillingAddressDraft = Record<BillingAddressField, string>;

/** The address the contact's invoices are made out to, ready to edit. */
export const billingAddressDraft = (
  contact: Parameters<typeof invoiceAddressOf>[0],
): BillingAddressDraft => {
  const address = invoiceAddressOf(contact);
  return {
    line1: address?.line1 ?? "",
    line2: address?.line2 ?? "",
    city: address?.city ?? "",
    postalCode: address?.postalCode ?? "",
    state: address?.state ?? "",
    country: address?.country ?? "",
  };
};

export const billingAddressKey = (draft: BillingAddressDraft) =>
  JSON.stringify(BILLING_ADDRESS_FIELDS.map((field) => draft[field].trim()));

const isEmptyBillingAddress = (draft: BillingAddressDraft) =>
  BILLING_ADDRESS_FIELDS.every((field) => draft[field].trim() === "");

/** The stored address; null when every field is empty. */
export const billingAddressPayload = (
  draft: BillingAddressDraft,
): ContactBillingAddress | null => {
  const line1 = draft.line1.trim();
  const line2 = draft.line2.trim();
  const city = draft.city.trim();
  const postalCode = draft.postalCode.trim();
  const state = draft.state.trim();
  const country = draft.country.trim();
  return isEmptyBillingAddress(draft)
    ? null
    : {
        ...(line1 !== "" && { line1 }),
        ...(line2 !== "" && { line2 }),
        ...(city !== "" && { city }),
        ...(postalCode !== "" && { postalCode }),
        ...(state !== "" && { state }),
        ...(country !== "" && { country }),
      };
};

type BillingAddressFieldsProps = {
  draft: BillingAddressDraft;
  onChange: (draft: BillingAddressDraft) => void;
  /** `issuing` marks what an invoice cannot do without; elsewhere a part may
   *  stay empty and a line says what an invoice still needs. */
  purpose: "contact" | "issuing";
};

export const BillingAddressFields = ({
  draft,
  onChange,
  purpose,
}: BillingAddressFieldsProps) => {
  const t = useTranslations();
  const id = useId();
  const incomplete =
    !isEmptyBillingAddress(draft) &&
    missingInvoiceAddressFields(draft).length > 0;
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {BILLING_ADDRESS_FIELDS.map((field) => (
          <Field key={field}>
            <FieldLabel htmlFor={`${id}-${field}`}>
              {t(BILLING_ADDRESS_LABELS[field])}
            </FieldLabel>
            <Input
              id={`${id}-${field}`}
              maxLength={CONTACT_WRITE_LIMITS.addressMaxLength[field]}
              onChange={(event) =>
                onChange({ ...draft, [field]: event.currentTarget.value })
              }
              required={purpose === "issuing" && REQUIRED_FIELDS.has(field)}
              value={draft[field]}
            />
            <FieldError />
          </Field>
        ))}
      </div>
      {purpose === "contact" && incomplete && (
        <p className="text-muted-foreground text-xs">
          {t(INVOICE_ISSUE_ERROR_KEYS.invoice_buyer_address_missing)}
        </p>
      )}
    </div>
  );
};
