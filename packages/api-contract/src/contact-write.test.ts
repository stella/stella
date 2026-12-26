import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  contactBankAccountSchema,
  contactCreateFieldsSchema,
  contactCustomFieldSchema,
  updateContactBodySchema,
} from "./contact-write";
import { CONTACT_WRITE_LIMITS } from "./limits";

for (const [field, limit] of Object.entries(
  CONTACT_WRITE_LIMITS.customFieldMaxLength,
)) {
  test(`custom field ${field} accepts its editor limit and rejects an extra character`, () => {
    const input = {
      id: "field",
      label: "Reference",
      value: "",
      [field]: "Ž".repeat(limit),
    };
    expect(v.is(contactCustomFieldSchema, input)).toBe(true);
    expect(
      v.is(contactCustomFieldSchema, {
        ...input,
        [field]: "Ž".repeat(limit + 1),
      }),
    ).toBe(false);
  });
}

test("contact currency and payment terms retain their bounds when updated or cleared", () => {
  const limits = {
    currency: "czk",
    paymentTermDays: CONTACT_WRITE_LIMITS.paymentTermDaysMax,
  };
  const create = { type: "person", displayName: "Ada" };
  const update = { expectedUpdatedAt: "2026-01-01T00:00:00.000Z" };
  expect(
    v.parse(contactCreateFieldsSchema, { ...create, ...limits }),
  ).toMatchObject(limits);
  expect(
    v.parse(updateContactBodySchema, { ...update, ...limits }),
  ).toMatchObject(limits);
  for (const patch of [
    { currency: "CZ" },
    { currency: "CZKK" },
    { paymentTermDays: -1 },
    { paymentTermDays: limits.paymentTermDays + 1 },
  ]) {
    expect(v.is(contactCreateFieldsSchema, { ...create, ...patch })).toBe(
      false,
    );
    expect(v.is(updateContactBodySchema, { ...update, ...patch })).toBe(false);
  }
  expect(
    v.is(updateContactBodySchema, {
      ...update,
      currency: null,
      paymentTermDays: null,
    }),
  ).toBe(true);
});

test("bank account properties round-trip and unknown properties are rejected", () => {
  const account = {
    iban: "CZ6508000000192000145399",
    bic: "GIBACZPX",
    accountNumber: "19-2000145399/0800",
    bankName: "Bank",
    currency: "czk",
  };
  expect(v.parse(contactBankAccountSchema, account)).toEqual({
    ...account,
    currency: "CZK",
  });
  for (const key of Object.keys(contactBankAccountSchema.entries)) {
    const invalid = { ...account, [`${key}Typo`]: "value" };
    const parsed = v.safeParse(contactBankAccountSchema, invalid);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.issues.map((issue) => issue.type)).toContain(
        "strict_object",
      );
    }
  }
});
