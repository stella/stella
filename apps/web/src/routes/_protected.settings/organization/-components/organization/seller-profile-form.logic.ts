import * as v from "valibot";

import {
  INVOICE_LAYOUTS,
  PARTY_IDENTIFIER_MAX_LENGTH,
} from "@stll/api-contract";
import type { SELLER_PROFILE_TEXT_FIELDS } from "@stll/api-contract";
import {
  SELLER_LOGO_MAX_UPLOAD_BYTES,
  SELLER_LOGO_UPLOAD_MIME_TYPES,
} from "@stll/api-contract/seller-logo";
import type { SellerLogoUploadMimeType } from "@stll/api-contract/seller-logo";
import { normalizeIban } from "@stll/invoicing";

import { changedValue } from "@/lib/organization/changed-value";
import type {
  SellerProfile,
  SellerProfileInput,
  SellerProfilePatch,
} from "@/lib/organization/seller-profiles";

/**
 * The profile's text fields; whether it is a VAT payer is a switch and its
 * invoice layout a choice.
 */
export type SellerProfileTextField = Exclude<
  keyof SellerProfileInput,
  "vatPayer" | "invoiceLayout"
>;

true satisfies Exclude<
  SellerProfileTextField,
  (typeof SELLER_PROFILE_TEXT_FIELDS)[number]
> extends never
  ? true
  : never;

export const SELLER_PROFILE_LIMITS = {
  legalName: 512,
  registrationId: PARTY_IDENTIFIER_MAX_LENGTH,
  taxId: PARTY_IDENTIFIER_MAX_LENGTH,
  vatId: PARTY_IDENTIFIER_MAX_LENGTH,
  registerEntry: 10_000,
  barRegistration: 10_000,
  addressLine1: 512,
  addressLine2: 512,
  city: 256,
  postalCode: 32,
  country: 128,
  email: 320,
  iban: 42,
  bic: 11,
  accountNumber: 64,
  defaultCurrency: 3,
  footerNotes: 10_000,
} as const satisfies Record<SellerProfileTextField, number>;

type SellerProfileValidationMessages = {
  required: string;
  invalidField: string;
  invalidEmail: string;
  invalidIban: string;
  invalidBic: string;
  invalidCurrency: string;
  vatPayerRequiresVatId: string;
};

export const sellerProfileFormSchema = (
  messages: SellerProfileValidationMessages,
) => {
  const optionalText = (maxLength: number) =>
    v.pipe(
      v.string(),
      v.trim(),
      v.maxLength(maxLength, messages.invalidField),
      v.transform((value) => (value === "" ? undefined : value)),
    );
  return v.pipe(
    v.object({
      legalName: v.pipe(
        v.string(),
        v.trim(),
        v.nonEmpty(messages.required),
        v.maxLength(SELLER_PROFILE_LIMITS.legalName, messages.invalidField),
      ),
      registrationId: optionalText(SELLER_PROFILE_LIMITS.registrationId),
      taxId: optionalText(SELLER_PROFILE_LIMITS.taxId),
      vatId: optionalText(SELLER_PROFILE_LIMITS.vatId),
      registerEntry: optionalText(SELLER_PROFILE_LIMITS.registerEntry),
      barRegistration: optionalText(SELLER_PROFILE_LIMITS.barRegistration),
      vatPayer: v.boolean(),
      addressLine1: optionalText(SELLER_PROFILE_LIMITS.addressLine1),
      addressLine2: optionalText(SELLER_PROFILE_LIMITS.addressLine2),
      city: optionalText(SELLER_PROFILE_LIMITS.city),
      postalCode: optionalText(SELLER_PROFILE_LIMITS.postalCode),
      country: optionalText(SELLER_PROFILE_LIMITS.country),
      email: v.pipe(
        v.string(),
        v.trim(),
        v.check(
          (value) => value === "" || v.is(v.pipe(v.string(), v.email()), value),
          messages.invalidEmail,
        ),
        v.maxLength(SELLER_PROFILE_LIMITS.email, messages.invalidField),
        v.transform((value) => (value === "" ? undefined : value)),
      ),
      iban: v.pipe(
        v.string(),
        v.trim(),
        v.rawTransform(({ dataset, addIssue, NEVER }) => {
          if (dataset.value === "") {
            return undefined;
          }
          const normalized = normalizeIban(dataset.value);
          if (normalized === null) {
            addIssue({ message: messages.invalidIban });
            return NEVER;
          }
          return normalized;
        }),
      ),
      bic: v.pipe(
        v.string(),
        v.trim(),
        v.toUpperCase(),
        v.check(
          (value) =>
            value === "" || /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/u.test(value),
          messages.invalidBic,
        ),
        v.transform((value) => (value === "" ? undefined : value)),
      ),
      accountNumber: optionalText(SELLER_PROFILE_LIMITS.accountNumber),
      defaultCurrency: v.pipe(
        v.string(),
        v.trim(),
        v.toUpperCase(),
        v.regex(/^[A-Z]{3}$/u, messages.invalidCurrency),
      ),
      footerNotes: optionalText(SELLER_PROFILE_LIMITS.footerNotes),
      invoiceLayout: v.picklist(INVOICE_LAYOUTS, messages.invalidField),
    } satisfies Record<keyof SellerProfileInput, v.GenericSchema>),
    v.forward(
      v.partialCheck(
        [["vatPayer"], ["vatId"]],
        (input) => !input.vatPayer || input.vatId !== undefined,
        messages.vatPayerRequiresVatId,
      ),
      ["vatId"],
    ),
    v.transform(
      ({
        legalName,
        registrationId,
        taxId,
        vatId,
        registerEntry,
        barRegistration,
        vatPayer,
        addressLine1,
        addressLine2,
        city,
        postalCode,
        country,
        email,
        iban,
        bic,
        accountNumber,
        defaultCurrency,
        footerNotes,
        invoiceLayout,
      }) =>
        ({
          legalName,
          defaultCurrency,
          vatPayer,
          invoiceLayout,
          ...(registrationId === undefined ? {} : { registrationId }),
          ...(taxId === undefined ? {} : { taxId }),
          ...(vatId === undefined ? {} : { vatId }),
          ...(registerEntry === undefined ? {} : { registerEntry }),
          ...(barRegistration === undefined ? {} : { barRegistration }),
          ...(addressLine1 === undefined ? {} : { addressLine1 }),
          ...(addressLine2 === undefined ? {} : { addressLine2 }),
          ...(city === undefined ? {} : { city }),
          ...(postalCode === undefined ? {} : { postalCode }),
          ...(country === undefined ? {} : { country }),
          ...(email === undefined ? {} : { email }),
          ...(iban === undefined ? {} : { iban }),
          ...(bic === undefined ? {} : { bic }),
          ...(accountNumber === undefined ? {} : { accountNumber }),
          ...(footerNotes === undefined ? {} : { footerNotes }),
        }) satisfies SellerProfileInput,
    ),
  );
};

type SellerProfilePatchOptions = {
  original: Pick<SellerProfile, keyof SellerProfileInput>;
  next: SellerProfileInput;
};

/** What an edit sends: the fields it changed, a cleared one as null. */
export const sellerProfilePatch = ({
  original,
  next,
}: SellerProfilePatchOptions) =>
  ({
    legalName: changedValue(original.legalName, next.legalName),
    registrationId: changedValue(
      original.registrationId,
      next.registrationId ?? null,
    ),
    taxId: changedValue(original.taxId, next.taxId ?? null),
    vatId: changedValue(original.vatId, next.vatId ?? null),
    registerEntry: changedValue(
      original.registerEntry,
      next.registerEntry ?? null,
    ),
    barRegistration: changedValue(
      original.barRegistration,
      next.barRegistration ?? null,
    ),
    vatPayer: changedValue(
      original.vatPayer,
      next.vatPayer ?? original.vatPayer,
    ),
    addressLine1: changedValue(
      original.addressLine1,
      next.addressLine1 ?? null,
    ),
    addressLine2: changedValue(
      original.addressLine2,
      next.addressLine2 ?? null,
    ),
    city: changedValue(original.city, next.city ?? null),
    postalCode: changedValue(original.postalCode, next.postalCode ?? null),
    country: changedValue(original.country, next.country ?? null),
    email: changedValue(original.email, next.email ?? null),
    iban: changedValue(original.iban, next.iban ?? null),
    bic: changedValue(original.bic, next.bic ?? null),
    accountNumber: changedValue(
      original.accountNumber,
      next.accountNumber ?? null,
    ),
    defaultCurrency: changedValue(
      original.defaultCurrency,
      next.defaultCurrency,
    ),
    footerNotes: changedValue(original.footerNotes, next.footerNotes ?? null),
    invoiceLayout: changedValue(
      original.invoiceLayout,
      next.invoiceLayout ?? original.invoiceLayout,
    ),
  }) satisfies Record<keyof SellerProfilePatch, unknown>;

/** The file chooser's filter: the types a logo upload accepts. */
export const SELLER_LOGO_ACCEPT = SELLER_LOGO_UPLOAD_MIME_TYPES.join(",");

/** The logo upload limit in megabytes, as the requirement copy states it. */
export const SELLER_LOGO_MAX_UPLOAD_MEGABYTES =
  SELLER_LOGO_MAX_UPLOAD_BYTES / (1024 * 1024);

/**
 * The upload type of a picked logo file, or `null` when the server would
 * refuse it for its type or size, so a doomed file is never uploaded.
 */
export const sellerLogoUploadType = ({
  type,
  size,
}: Pick<File, "type" | "size">): SellerLogoUploadMimeType | null => {
  if (size < 1 || size > SELLER_LOGO_MAX_UPLOAD_BYTES) {
    return null;
  }
  return (
    SELLER_LOGO_UPLOAD_MIME_TYPES.find((candidate) => candidate === type) ??
    null
  );
};
