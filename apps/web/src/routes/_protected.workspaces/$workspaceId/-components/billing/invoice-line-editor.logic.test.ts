import { expect, test } from "bun:test";

import { takeStoredValues } from "./invoice-line-editor.logic";

const STORED = {
  description: "Lease review",
  quantity: "1.5",
  unitPrice: "25.00",
};
const NEWER = {
  description: "By a colleague",
  quantity: "2",
  unitPrice: "30.00",
};
const FORMAT = { currency: "EUR", locale: "en-GB" };

const take = (typed: Partial<typeof STORED>, stored = NEWER) =>
  takeStoredValues({
    ...FORMAT,
    typed: { ...STORED, ...typed },
    unedited: STORED,
    stored,
  });

test("fields nobody edited show what is stored", () => {
  expect(take({})).toEqual(NEWER);
});

test.each([
  { description: "Lease review, call" },
  { quantity: "3" },
  { unitPrice: "26.00" },
  // Not an amount yet: still what the person is typing.
  { quantity: "" },
  { unitPrice: "26,0,0" },
])("an edited field alone keeps what was typed: %j", (typed) => {
  expect(take(typed)).toEqual({ ...NEWER, ...typed });
});

test("the same amount written another way is not an edit", () => {
  expect(take({ quantity: "1.50", unitPrice: "25" })).toEqual(NEWER);
});

test("an edit that is stored by now shows as it is stored", () => {
  expect(take({ quantity: "2.0", unitPrice: "30" })).toEqual(NEWER);
});

test("amounts are read as the person writes them", () => {
  expect(
    takeStoredValues({
      currency: "EUR",
      locale: "sk-SK",
      typed: { ...STORED, quantity: "1,50", unitPrice: "25" },
      unedited: { ...STORED, quantity: "1,5", unitPrice: "25,00" },
      stored: { ...NEWER, quantity: "2,25", unitPrice: "30,00" },
    }),
  ).toEqual({ ...NEWER, quantity: "2,25", unitPrice: "30,00" });
});
