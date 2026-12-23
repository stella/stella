import { useId } from "react";

import { useTranslations } from "use-intl";

import type { ContactBillingAddress } from "@stll/api-contract/contact-write";
import {
  BILLING_ADDRESS_FIELDS,
  billingAddressOf,
  INVOICE_ADDRESS_FIELDS,
  missingInvoiceAddressFields,
  otherInvoiceAddressOf,
} from "@stll/api-contract/invoice-address";
import type { BillingAddressField } from "@stll/api-contract/invoice-address";
import { CONTACT_WRITE_LIMITS } from "@stll/api-contract/limits";
import { UserText } from "@stll/ui/bidi-text";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Input } from "@stll/ui/input";

import { useCanEditContact } from "@/hooks/use-can-edit-contact";
import { usePermissions } from "@/hooks/use-permissions";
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

export const EMPTY_BILLING_ADDRESS: BillingAddressDraft = {
  line1: "",
  line2: "",
  city: "",
  postalCode: "",
  state: "",
  country: "",
};

/** The contact's own billing address, ready to edit. */
export const billingAddressDraft = (
  contact: Parameters<typeof billingAddressOf>[0],
): BillingAddressDraft => ({
  ...EMPTY_BILLING_ADDRESS,
  ...billingAddressOf(contact),
});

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

type OtherInvoiceAddressProps = {
  contact: Parameters<typeof billingAddressOf>[0] &
    Parameters<typeof otherInvoiceAddressOf>[0];
};

/** Names the address invoices use while the contact has no billing address. */
export const OtherInvoiceAddress = ({ contact }: OtherInvoiceAddressProps) => {
  const t = useTranslations();
  const other =
    billingAddressOf(contact) === undefined
      ? otherInvoiceAddressOf(contact)
      : undefined;
  if (other === undefined) {
    return null;
  }
  return (
    <p className="text-muted-foreground mb-3 text-sm">
      {t("contacts.billing.otherAddressUsed")}{" "}
      <UserText>
        {BILLING_ADDRESS_FIELDS.map((field) => other[field]?.trim())
          .filter(Boolean)
          .join(", ")}
      </UserText>
    </p>
  );
};

type AddressPurpose = "contact" | "issuing" | "invoice";

/** Whether the member may change the record an address is stored on. */
export const useCanEditAddress = (purpose: AddressPurpose) => {
  const canEditContact = useCanEditContact();
  const canEditInvoice = usePermissions({ invoice: ["update"] });
  return purpose === "invoice" ? canEditInvoice : canEditContact;
};

type BillingAddressFieldsProps = {
  draft: BillingAddressDraft;
  onChange: (draft: BillingAddressDraft) => void;
  /** `issuing` and `invoice` mark what an invoice cannot do without; on a
   *  contact a part may stay empty and a line says what an invoice still
   *  needs. An `invoice` stores no state or region. */
  purpose: AddressPurpose;
};

const INVOICE_STORED_FIELDS = BILLING_ADDRESS_FIELDS.filter(
  (field) => field !== "state",
);

export const BillingAddressFields = ({
  draft,
  onChange,
  purpose,
}: BillingAddressFieldsProps) => {
  const t = useTranslations();
  const id = useId();
  // Decided here, so every place that shows these fields respects it.
  const canEdit = useCanEditAddress(purpose);
  const fields =
    purpose === "invoice" ? INVOICE_STORED_FIELDS : BILLING_ADDRESS_FIELDS;
  const isRequired = (field: BillingAddressField) =>
    purpose !== "contact" && REQUIRED_FIELDS.has(field);
  const incomplete =
    !isEmptyBillingAddress(draft) &&
    missingInvoiceAddressFields(draft).length > 0;
  return (
    <fieldset className="flex flex-col gap-3" disabled={!canEdit}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {fields.map((field) => (
          <Field
            key={field}
            // `required` alone takes spaces for an answer.
            validate={(value) =>
              isRequired(field) &&
              typeof value === "string" &&
              value.trim() === ""
                ? t("common.required")
                : null
            }
          >
            <FieldLabel htmlFor={`${id}-${field}`}>
              {t(BILLING_ADDRESS_LABELS[field])}
            </FieldLabel>
            <Input
              id={`${id}-${field}`}
              maxLength={CONTACT_WRITE_LIMITS.addressMaxLength[field]}
              onChange={(event) =>
                onChange({ ...draft, [field]: event.currentTarget.value })
              }
              required={isRequired(field)}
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
    </fieldset>
  );
};
