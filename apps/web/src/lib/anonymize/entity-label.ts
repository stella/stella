import type { ChatAnonEntityLabel } from "@stll/anonymize-chat";

import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";

/** How each kind of anonymized value is named on screen, in picker order. */
export const ANONYMIZATION_LABEL_TRANSLATION_KEY = {
  misc: "common.anonymizationLabels.miscellaneous",
  organization: "common.anonymizationLabels.organization",
  person: "common.anonymizationLabels.person",
  address: "common.anonymizationLabels.address",
  country: "common.country",
  "phone number": "common.anonymizationLabels.phoneNumber",
  "email address": "common.anonymizationLabels.emailAddress",
  date: "common.anonymizationLabels.date",
  "date of birth": "common.anonymizationLabels.dateOfBirth",
  "bank account number": "common.anonymizationLabels.bankAccountNumber",
  iban: "common.anonymizationLabels.iban",
  "tax identification number":
    "common.anonymizationLabels.taxIdentificationNumber",
  "identity card number": "common.anonymizationLabels.identityCardNumber",
  "birth number": "common.anonymizationLabels.birthNumber",
  "national identification number":
    "common.anonymizationLabels.nationalIdentificationNumber",
  "social security number": "common.anonymizationLabels.socialSecurityNumber",
  "registration number": "common.anonymizationLabels.registrationNumber",
  "case number": "caseLaw.columns.caseNumber",
  "reference number": "common.anonymizationLabels.referenceNumber",
  "credit card number": "common.anonymizationLabels.creditCardNumber",
  "passport number": "common.anonymizationLabels.passportNumber",
  crypto: "common.anonymizationLabels.crypto",
  "monetary amount": "common.anonymizationLabels.monetaryAmount",
  "land parcel": "common.anonymizationLabels.landParcel",
} as const satisfies Record<ChatAnonEntityLabel, TranslationKey>;

export const ANONYMIZATION_LABEL_OPTIONS = keysOf(
  ANONYMIZATION_LABEL_TRANSLATION_KEY,
);
