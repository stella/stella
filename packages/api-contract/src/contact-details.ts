import * as v from "valibot";

import { cents } from "@stll/money";

import { apiDateTimeSchema } from "./api-date";
import { INVOICE_LANGUAGES } from "./billing";
import { persistedContactDateSchema } from "./contact-date";
import {
  contactAddressSchema,
  contactEmailSchema,
  contactPhoneSchema,
} from "./contact-write";
import { isJsonObject, type JsonObject } from "./json-value";
import { type SafeId, safeIdSchema } from "./safe-id";
import {
  CONTACT_TYPES,
  SANCTIONS_CONTACT_MODES,
  TIME_BILLING_FORMATS,
  WORKSPACE_CONTACT_ROLES,
} from "./workspace-contacts";

const optionalText = v.exactOptional(v.string());
const nullableText = v.nullable(v.string());
const primary = { isPrimary: v.boolean(), label: optionalText };
const address = {
  line1: optionalText,
  line2: optionalText,
  city: optionalText,
  state: optionalText,
  postalCode: optionalText,
  country: optionalText,
};

// Read the persisted shapes without applying today's write limits or
// normalizing existing values such as bank names and currency codes.
const email = v.object({
  type: contactEmailSchema.entries.type,
  address: v.string(),
  ...primary,
});
const phone = v.object({
  type: contactPhoneSchema.entries.type,
  number: v.string(),
  ...primary,
});
const postalAddress = v.object({
  ...address,
  type: contactAddressSchema.entries.type,
  line1: v.string(),
  ...primary,
});
const bankAccount = v.object({
  iban: optionalText,
  bic: optionalText,
  accountNumber: optionalText,
  bankName: optionalText,
  currency: optionalText,
});
const metadata = v.intersect([
  v.object({
    dataBoxes: v.exactOptional(
      v.array(v.object({ id: v.string(), ...primary })),
    ),
    customFields: v.exactOptional(
      v.array(
        v.object({ id: v.string(), label: v.string(), value: v.string() }),
      ),
    ),
  }),
  v.object({
    version: v.literal(1),
    custom: v.exactOptional(v.custom<JsonObject>(isJsonObject)),
  }),
]);
const attorney = v.nullable(
  v.object({ id: v.string(), image: nullableText, name: v.string() }),
);
// The server reads Date instances. JSON preserves their instants as strings,
// including both lists of nested matters.
const detailsWith = <Instant extends v.GenericSchema>(instant: Instant) => {
  const matter = {
    color: nullableText,
    createdAt: instant,
    id: v.pipe(
      safeIdSchema,
      v.transform((id): SafeId<"workspace"> => id),
    ),
    name: v.string(),
  };

  return v.object({
    id: v.pipe(
      safeIdSchema,
      v.transform((id): SafeId<"contact"> => id),
    ),
    organizationId: v.pipe(
      safeIdSchema,
      v.transform((id): SafeId<"organization"> => id),
    ),
    type: v.picklist(CONTACT_TYPES),
    prefix: nullableText,
    firstName: nullableText,
    middleName: nullableText,
    lastName: nullableText,
    suffix: nullableText,
    dateOfBirth: v.nullable(persistedContactDateSchema),
    nationalityCodes: v.array(v.string()),
    organizationName: nullableText,
    sanctionsMonitoringMode: v.picklist(SANCTIONS_CONTACT_MODES),
    displayName: v.string(),
    notes: nullableText,
    emails: v.nullable(v.array(email)),
    phones: v.nullable(v.array(phone)),
    addresses: v.nullable(v.array(postalAddress)),
    tags: v.nullable(v.array(v.string())),
    metadata: v.nullable(metadata),
    color: nullableText,
    timeBillingFormat: v.picklist(TIME_BILLING_FORMATS),
    registrationNumber: nullableText,
    taxId: nullableText,
    vatId: nullableText,
    vatPayer: v.nullable(v.boolean()),
    bankAccounts: v.nullable(v.array(bankAccount)),
    billingAddress: v.nullable(v.object(address)),
    defaultHourlyRate: v.nullable(
      v.pipe(v.number(), v.safeInteger(), v.transform(cents)),
    ),
    currency: nullableText,
    paymentTermDays: v.nullable(v.number()),
    invoiceLanguage: v.nullable(v.picklist(INVOICE_LANGUAGES)),
    originatingAttorneyId: nullableText,
    originatingAttorney: attorney,
    responsibleAttorneyId: nullableText,
    responsibleAttorney: attorney,
    externalSource: nullableText,
    externalId: nullableText,
    externalChangeKey: nullableText,
    importedAt: v.nullable(instant),
    createdBy: nullableText,
    createdAt: instant,
    updatedAt: instant,
    clientMatterCount: v.number(),
    clientMatters: v.array(v.object(matter)),
    partyCount: v.number(),
    partyMatters: v.array(
      v.object({
        ...matter,
        roles: v.array(v.picklist(WORKSPACE_CONTACT_ROLES)),
      }),
    ),
  });
};

export const contactDetailsSchema = detailsWith(v.date());
export const contactDetailsWireSchema = detailsWith(apiDateTimeSchema);
