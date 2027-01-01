import * as v from "valibot";

import { US_BANK_ACCOUNT_TYPES } from "@stll/api-contract/billing";
import { currencyCodeSchema } from "@stll/api-contract/currency-code";

import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";

const label = displayNameSchema({ maxLength: 128 });
const bankName = displayNameSchema({ maxLength: 256 });
const iban = v.pipe(v.string(), v.minLength(1), v.maxLength(42));
const bic = v.pipe(
  v.string(),
  v.maxLength(11),
  v.regex(/^[A-Za-z]{6}[A-Za-z0-9]{2}([A-Za-z0-9]{3})?$/u),
);
const accountNumber = v.pipe(v.string(), v.minLength(1), v.maxLength(64));
const ukSortCode = v.pipe(v.string(), v.minLength(6), v.maxLength(12));
const ukAccountNumber = v.pipe(v.string(), v.minLength(8), v.maxLength(16));
const usRoutingNumber = v.pipe(v.string(), v.minLength(9), v.maxLength(16));
const usAccountNumber = v.pipe(v.string(), v.minLength(4), v.maxLength(24));
const usAccountType = v.picklist(US_BANK_ACCOUNT_TYPES);

export const settlementAccountParams = v.strictObject({
  sellerProfileId: resourceIdSchema("sellerProfile"),
  settlementAccountId: resourceIdSchema("settlementAccount"),
});

const baseCreateFields = {
  label,
  currency: currencyCodeSchema,
  bankName: v.optional(bankName),
  isDefault: v.optional(v.boolean()),
};

export const createSettlementAccountBody = v.variant("scheme", [
  v.strictObject({
    ...baseCreateFields,
    scheme: v.literal("iban"),
    iban: v.optional(iban),
    bic: v.optional(bic),
    accountNumber: v.optional(accountNumber),
  }),
  v.strictObject({
    ...baseCreateFields,
    scheme: v.literal("uk_domestic"),
    sortCode: ukSortCode,
    accountNumber: ukAccountNumber,
    bic: v.optional(bic),
  }),
  v.strictObject({
    ...baseCreateFields,
    scheme: v.literal("us_domestic"),
    routingNumber: usRoutingNumber,
    accountNumber: usAccountNumber,
    accountType: usAccountType,
    bic: v.optional(bic),
  }),
]);

export const updateSettlementAccountBody = v.strictObject({
  label: v.optional(label),
  bankName: v.optional(v.nullable(bankName)),
  iban: v.optional(iban),
  bic: v.optional(v.nullable(bic)),
  accountNumber: v.optional(v.nullable(accountNumber)),
  sortCode: v.optional(ukSortCode),
  routingNumber: v.optional(usRoutingNumber),
  accountType: v.optional(usAccountType),
});
