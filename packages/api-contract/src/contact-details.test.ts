import { expect, test } from "bun:test";
import * as v from "valibot";

import { contactBirthDateSchema } from "./contact-date";
import { contactDetailsSchema } from "./contact-details";

const { dateOfBirth, bankAccounts, metadata } = contactDetailsSchema.entries;

test.each([
  { precision: "year", year: 1000 },
  { precision: "month", year: 1899, month: 12 },
  { precision: "day", year: 1600, month: 2, day: 29 },
  { precision: "day", year: 9999, month: 12, day: 31 },
])(
  "reads stored $precision precision independently of write chronology",
  (date) => {
    expect(v.safeParse(contactBirthDateSchema, date).success).toBe(false);
    expect(v.parse(dateOfBirth, date)).toEqual(date);
  },
);

test.each([
  { precision: "year", year: 999 },
  { precision: "year", year: 10_000 },
  { precision: "month", year: 1899, month: 13 },
  { precision: "day", year: 1700, month: 2, day: 29 },
])("rejects invalid stored dates at $precision precision", (date) => {
  expect(v.safeParse(dateOfBirth, date).success).toBe(false);
});

test("reads existing accounts without currency or display name normalization", () => {
  const accounts = [{ currency: "czk", bankName: "  Česká spořitelna  " }];
  expect(v.parse(bankAccounts, accounts)).toEqual(accounts);
});

test("keeps custom JSON keys and projects only declared metadata fields", () => {
  const stored = {
    version: 1,
    custom: { constructor: [{ branch: "Brno", flags: [true, null, 2] }] },
    dataBoxes: [{ id: "p2f7w3b", isPrimary: true }],
  } satisfies v.InferOutput<typeof metadata>;
  expect(v.parse(metadata, { ...stored, internal: true })).toEqual(stored);
  expect(
    v.safeParse(metadata, { ...stored, custom: { when: new Date(0) } }).success,
  ).toBe(false);
});
