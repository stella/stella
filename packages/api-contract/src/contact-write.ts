import * as v from "valibot";

import { DATA_BOX_ID_PATTERN, EMAIL_ADDRESS_PATTERN } from "@stll/agent-input";

import { apiDateTimeSchema } from "./api-date";
import { INVOICE_LANGUAGES } from "./billing";
import { contactBirthDateSchema } from "./contact-date";
import { CURRENCY_CODE_LENGTH } from "./currency-code";
import { displayNameSchema } from "./display-name";
import { CONTACT_WRITE_LIMITS } from "./limits";
import { PARTY_IDENTIFIER_MAX_LENGTH } from "./party-identifiers";
import { userIdSchema } from "./safe-id";
import {
  CONTACT_ADDRESS_TYPES,
  CONTACT_EMAIL_TYPES,
  CONTACT_PHONE_TYPES,
  CONTACT_TYPES,
} from "./workspace-contacts";

const contactCurrencyCodeSchema = v.pipe(
  v.string(),
  v.length(CURRENCY_CODE_LENGTH),
  v.regex(/^[A-Za-z]{3}$/u),
  v.transform((code) => code.toUpperCase()),
);

export const MAX_CONTACT_NATIONALITY_CODES = 250;

export const contactNationalityCodesSchema = v.pipe(
  v.array(v.pipe(v.string(), v.regex(/^[A-Z]{2}$/u))),
  v.maxLength(MAX_CONTACT_NATIONALITY_CODES),
  v.check(
    (codes) => new Set(codes).size === codes.length,
    "Nationality codes must be unique",
  ),
);

export const contactBankAccountSchema = v.strictObject({
  iban: v.exactOptional(v.pipe(v.string(), v.maxLength(34))),
  bic: v.exactOptional(v.pipe(v.string(), v.maxLength(11))),
  accountNumber: v.exactOptional(v.pipe(v.string(), v.maxLength(64))),
  bankName: v.exactOptional(
    displayNameSchema({ maxLength: 256, allowEmpty: true }),
  ),
  currency: v.exactOptional(contactCurrencyCodeSchema),
});

export const contactBillingAddressSchema = v.object({
  line1: v.exactOptional(v.pipe(v.string(), v.maxLength(512))),
  line2: v.exactOptional(v.pipe(v.string(), v.maxLength(512))),
  city: v.exactOptional(v.pipe(v.string(), v.maxLength(256))),
  state: v.exactOptional(v.pipe(v.string(), v.maxLength(256))),
  postalCode: v.exactOptional(v.pipe(v.string(), v.maxLength(32))),
  country: v.exactOptional(v.pipe(v.string(), v.maxLength(128))),
});

export const contactEmailSchema = v.object({
  type: v.picklist(CONTACT_EMAIL_TYPES),
  address: v.pipe(v.string(), v.regex(EMAIL_ADDRESS_PATTERN), v.maxLength(320)),
  isPrimary: v.boolean(),
  label: v.exactOptional(v.pipe(v.string(), v.maxLength(128))),
});

export const contactPhoneSchema = v.object({
  type: v.picklist(CONTACT_PHONE_TYPES),
  number: v.pipe(v.string(), v.minLength(1), v.maxLength(32)),
  isPrimary: v.boolean(),
  label: v.exactOptional(v.pipe(v.string(), v.maxLength(128))),
});

export const contactDataBoxSchema = v.object({
  id: v.pipe(v.string(), v.regex(DATA_BOX_ID_PATTERN)),
  isPrimary: v.boolean(),
  label: v.exactOptional(v.pipe(v.string(), v.maxLength(128))),
});

export const contactCustomFieldSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  label: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(CONTACT_WRITE_LIMITS.customFieldMaxLength.label),
  ),
  value: v.pipe(
    v.string(),
    v.maxLength(CONTACT_WRITE_LIMITS.customFieldMaxLength.value),
  ),
});

export const contactMetadataSchema = v.object({
  dataBoxes: v.exactOptional(
    v.pipe(v.array(contactDataBoxSchema), v.maxLength(20)),
  ),
  customFields: v.exactOptional(
    v.pipe(v.array(contactCustomFieldSchema), v.maxLength(50)),
  ),
});

export const contactAddressSchema = v.object({
  type: v.picklist(CONTACT_ADDRESS_TYPES),
  line1: v.pipe(v.string(), v.maxLength(512)),
  line2: v.exactOptional(v.pipe(v.string(), v.maxLength(512))),
  city: v.exactOptional(v.pipe(v.string(), v.maxLength(256))),
  state: v.exactOptional(v.pipe(v.string(), v.maxLength(256))),
  postalCode: v.exactOptional(v.pipe(v.string(), v.maxLength(32))),
  country: v.exactOptional(v.pipe(v.string(), v.maxLength(128))),
  isPrimary: v.boolean(),
  label: v.exactOptional(v.pipe(v.string(), v.maxLength(128))),
});

const minorUnitAmountSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(Number.MAX_SAFE_INTEGER),
);

const contactNameAffixSchema = v.optional(
  displayNameSchema({
    maxLength: CONTACT_WRITE_LIMITS.nameAffixMaxLength,
    allowEmpty: true,
  }),
);

const contactNamePartSchema = v.optional(
  displayNameSchema({
    maxLength: CONTACT_WRITE_LIMITS.namePartMaxLength,
    allowEmpty: true,
  }),
);

export const contactCreateFieldsSchema = v.object({
  type: v.picklist(CONTACT_TYPES),
  prefix: contactNameAffixSchema,
  firstName: contactNamePartSchema,
  middleName: contactNamePartSchema,
  lastName: contactNamePartSchema,
  suffix: contactNameAffixSchema,
  dateOfBirth: v.optional(contactBirthDateSchema),
  nationalityCodes: v.optional(contactNationalityCodesSchema),
  organizationName: v.optional(
    displayNameSchema({
      maxLength: CONTACT_WRITE_LIMITS.organizationNameMaxLength,
      allowEmpty: true,
    }),
  ),
  displayName: displayNameSchema({
    maxLength: CONTACT_WRITE_LIMITS.displayNameMaxLength,
  }),
  notes: v.optional(v.string()),
  emails: v.optional(v.pipe(v.array(contactEmailSchema), v.maxLength(20))),
  phones: v.optional(v.pipe(v.array(contactPhoneSchema), v.maxLength(20))),
  addresses: v.optional(v.pipe(v.array(contactAddressSchema), v.maxLength(10))),
  metadata: v.optional(contactMetadataSchema),
  tags: v.optional(v.pipe(v.array(v.string()), v.maxLength(50))),
  color: v.optional(v.pipe(v.string(), v.maxLength(32))),
  registrationNumber: v.optional(
    v.pipe(v.string(), v.maxLength(PARTY_IDENTIFIER_MAX_LENGTH)),
  ),
  taxId: v.optional(
    v.pipe(v.string(), v.maxLength(PARTY_IDENTIFIER_MAX_LENGTH)),
  ),
  vatId: v.optional(
    v.pipe(v.string(), v.maxLength(PARTY_IDENTIFIER_MAX_LENGTH)),
  ),
  vatPayer: v.optional(v.nullable(v.boolean())),
  bankAccounts: v.optional(
    v.pipe(v.array(contactBankAccountSchema), v.maxLength(10)),
  ),
  billingAddress: v.optional(contactBillingAddressSchema),
  defaultHourlyRate: v.optional(minorUnitAmountSchema),
  currency: v.optional(
    v.pipe(
      v.string(),
      v.minLength(CURRENCY_CODE_LENGTH),
      v.maxLength(CURRENCY_CODE_LENGTH),
    ),
  ),
  paymentTermDays: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(CONTACT_WRITE_LIMITS.paymentTermDaysMax),
    ),
  ),
  invoiceLanguage: v.optional(v.nullable(v.picklist(INVOICE_LANGUAGES))),
  originatingAttorneyId: v.optional(userIdSchema),
  responsibleAttorneyId: v.optional(userIdSchema),
});

const nullableContactUpdateEntries = {
  prefix: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.prefix.wrapped),
  ),
  firstName: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.firstName.wrapped),
  ),
  middleName: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.middleName.wrapped),
  ),
  lastName: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.lastName.wrapped),
  ),
  suffix: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.suffix.wrapped),
  ),
  dateOfBirth: v.optional(v.nullable(contactBirthDateSchema)),
  nationalityCodes: v.optional(v.nullable(contactNationalityCodesSchema)),
  organizationName: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.organizationName.wrapped),
  ),
  notes: v.optional(v.nullable(v.string())),
  emails: v.optional(
    v.nullable(v.pipe(v.array(contactEmailSchema), v.maxLength(20))),
  ),
  phones: v.optional(
    v.nullable(v.pipe(v.array(contactPhoneSchema), v.maxLength(20))),
  ),
  addresses: v.optional(
    v.nullable(v.pipe(v.array(contactAddressSchema), v.maxLength(10))),
  ),
  metadata: v.optional(v.nullable(contactMetadataSchema)),
  tags: v.optional(v.nullable(v.pipe(v.array(v.string()), v.maxLength(50)))),
  color: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.color.wrapped),
  ),
  registrationNumber: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.registrationNumber.wrapped),
  ),
  taxId: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.taxId.wrapped),
  ),
  vatId: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.vatId.wrapped),
  ),
  vatPayer: v.optional(v.nullable(v.boolean())),
  bankAccounts: v.optional(
    v.nullable(v.pipe(v.array(contactBankAccountSchema), v.maxLength(10))),
  ),
  billingAddress: v.optional(v.nullable(contactBillingAddressSchema)),
  defaultHourlyRate: v.optional(v.nullable(minorUnitAmountSchema)),
  currency: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.currency.wrapped),
  ),
  paymentTermDays: v.optional(
    v.nullable(contactCreateFieldsSchema.entries.paymentTermDays.wrapped),
  ),
  invoiceLanguage: v.optional(v.nullable(v.picklist(INVOICE_LANGUAGES))),
  originatingAttorneyId: v.optional(v.nullable(userIdSchema)),
  responsibleAttorneyId: v.optional(v.nullable(userIdSchema)),
};

export const updateContactBodySchema = v.object({
  /** The `updatedAt` read with the contact; a later change refuses the save. */
  expectedUpdatedAt: apiDateTimeSchema,
  type: v.optional(v.picklist(CONTACT_TYPES)),
  ...nullableContactUpdateEntries,
  displayName: v.optional(contactCreateFieldsSchema.entries.displayName),
});

export type ContactBankAccount = v.InferOutput<typeof contactBankAccountSchema>;
export type ContactBillingAddress = v.InferOutput<
  typeof contactBillingAddressSchema
>;
export type ContactEmail = v.InferOutput<typeof contactEmailSchema>;
export type ContactPhone = v.InferOutput<typeof contactPhoneSchema>;
export type ContactDataBox = v.InferOutput<typeof contactDataBoxSchema>;
export type ContactCustomField = v.InferOutput<typeof contactCustomFieldSchema>;
export type ContactMetadata = v.InferOutput<typeof contactMetadataSchema>;
export type ContactAddress = v.InferOutput<typeof contactAddressSchema>;
