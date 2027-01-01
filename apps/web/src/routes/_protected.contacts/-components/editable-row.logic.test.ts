import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  contactCreateFieldsSchema,
  updateContactBodySchema,
} from "@stll/api-contract/contact-write";
import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";

import {
  buildContactRatePayload,
  buildNumericContactPayload,
  buildTextContactPayload,
  contactRateInput,
  draftAsStored,
  EDITABLE_FIELD_POLICY,
  getEditableFieldInputAttributes,
} from "@/routes/_protected.contacts/-components/editable-row.logic";

describe("contact editor bounds", () => {
  for (const [field, policy] of Object.entries(EDITABLE_FIELD_POLICY)) {
    if (policy.valueKind !== "text" || policy.maxLength === null) {
      continue;
    }
    // HTML maxlength counts UTF-16 units. The final letter occupies two.
    const atLimit =
      field === "currency"
        ? "A".repeat(policy.maxLength)
        : `${"č".repeat(policy.maxLength - 2)}𐐀`;
    test(`${field} reaches the same limit on create and update`, () => {
      for (const value of [atLimit, `${atLimit}A`]) {
        const accepted = value === atLimit;
        const patch = { [field]: value };
        const create = { type: "person", displayName: "Ada", ...patch };
        expect(v.is(contactCreateFieldsSchema, create)).toBe(accepted);
        const update = {
          expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
          ...patch,
        };
        expect(v.is(updateContactBodySchema, update)).toBe(accepted);
      }
    });
  }
});

describe("contact numeric editable fields", () => {
  test("builds exact payloads for valid integers and clearing", () => {
    expect(buildNumericContactPayload("paymentTermDays", "0")).toEqual({
      status: "valid",
      payload: { paymentTermDays: 0 },
    });
    expect(buildNumericContactPayload("paymentTermDays", "365")).toEqual({
      status: "valid",
      payload: { paymentTermDays: 365 },
    });
    expect(buildNumericContactPayload("paymentTermDays", "")).toEqual({
      status: "valid",
      payload: { paymentTermDays: null },
    });
  });

  test("rejects partial, non-integer, negative, unsafe, and out-of-range tokens", () => {
    const numericFields = ["paymentTermDays"] as const;
    const invalidInputs = [
      "12oops",
      "1e3",
      "12.5",
      "-1",
      "+12",
      "9007199254740992",
    ];

    for (const field of numericFields) {
      for (const input of invalidInputs) {
        expect(buildNumericContactPayload(field, input)).toEqual({
          status: "invalid",
        });
      }
    }

    expect(buildNumericContactPayload("paymentTermDays", "366")).toEqual({
      status: "invalid",
    });
  });

  test("preserves raw numeric tokens for validation", () => {
    expect(getEditableFieldInputAttributes("defaultHourlyRate")).toEqual({
      type: "text",
      inputMode: "decimal",
    });
    expect(getEditableFieldInputAttributes("paymentTermDays")).toEqual({
      type: "text",
      inputMode: "numeric",
    });
  });
});

describe("contact text editable fields", () => {
  test("maps every field to its exact API property", () => {
    expect([
      buildTextContactPayload("prefix", "Dr"),
      buildTextContactPayload("firstName", "Ada"),
      buildTextContactPayload("middleName", "M"),
      buildTextContactPayload("lastName", "Lovelace"),
      buildTextContactPayload("suffix", "KC"),
      buildTextContactPayload("organizationName", "Analytical Engines"),
      buildTextContactPayload("displayName", "Ada Lovelace"),
      buildTextContactPayload("notes", "Counsel"),
      buildTextContactPayload("registrationNumber", "123"),
      buildTextContactPayload("taxId", "GB123"),
      buildTextContactPayload("currency", "GBP"),
    ]).toEqual([
      { prefix: "Dr" },
      { firstName: "Ada" },
      { middleName: "M" },
      { lastName: "Lovelace" },
      { suffix: "KC" },
      { organizationName: "Analytical Engines" },
      { displayName: "Ada Lovelace" },
      { notes: "Counsel" },
      { registrationNumber: "123" },
      { taxId: "GB123" },
      { currency: "GBP" },
    ]);
  });

  test("clears every optional text field with null", () => {
    expect([
      buildTextContactPayload("prefix", ""),
      buildTextContactPayload("firstName", ""),
      buildTextContactPayload("middleName", ""),
      buildTextContactPayload("lastName", ""),
      buildTextContactPayload("suffix", ""),
      buildTextContactPayload("organizationName", ""),
      buildTextContactPayload("notes", ""),
      buildTextContactPayload("registrationNumber", ""),
      buildTextContactPayload("taxId", ""),
      buildTextContactPayload("currency", ""),
    ]).toEqual([
      { prefix: null },
      { firstName: null },
      { middleName: null },
      { lastName: null },
      { suffix: null },
      { organizationName: null },
      { notes: null },
      { registrationNumber: null },
      { taxId: null },
      { currency: null },
    ]);
  });
});

describe("contact hourly rates", () => {
  test("saves localized decimals and unambiguous dots exactly", () => {
    for (const locale of ["sk", "cs", "de", "pl"]) {
      for (const trimmedInput of ["150,50", "150.50"]) {
        expect(
          buildContactRatePayload({ trimmedInput, currency: "EUR", locale }),
        ).toEqual({
          status: "valid",
          payload: { defaultHourlyRate: cents(15_050) },
        });
      }
      expect(
        buildContactRatePayload({
          trimmedInput: "1,005",
          currency: "EUR",
          locale,
        }),
      ).toEqual({ status: "invalid" });
      expect(
        buildContactRatePayload({
          trimmedInput: "150,500",
          currency: "KWD",
          locale,
        }),
      ).toEqual({
        status: "valid",
        payload: { defaultHourlyRate: cents(150_500) },
      });
      expect(
        buildContactRatePayload({
          trimmedInput: "150,50",
          currency: "JPY",
          locale,
        }),
      ).toEqual({ status: "invalid" });
    }
    expect(
      buildContactRatePayload({
        trimmedInput: "١٥٠٫٥٠",
        currency: "EUR",
        locale: "ar-u-nu-arab",
      }),
    ).toEqual({
      status: "valid",
      payload: { defaultHourlyRate: cents(15_050) },
    });
    expect(
      buildContactRatePayload({
        trimmedInput: "150,50",
        currency: "EUR",
        locale: "en",
      }),
    ).toEqual({
      status: "valid",
      payload: { defaultHourlyRate: cents(15_050) },
    });
  });

  test("accepts locale grouping but rejects ambiguous or mixed separators", () => {
    for (const { locale, trimmedInput } of [
      { locale: "en", trimmedInput: "1,234.50" },
      { locale: "cs", trimmedInput: "1.234,50" },
      { locale: "de", trimmedInput: "1.234,50" },
      { locale: "fr", trimmedInput: "1 234,50" },
      { locale: "fr", trimmedInput: "1\u00a0234,50" },
      { locale: "fr", trimmedInput: "1\u202f234,50" },
      { locale: "ar-u-nu-arab", trimmedInput: "١٬٢٣٤٫٥٠" },
    ]) {
      expect(
        buildContactRatePayload({ trimmedInput, currency: "EUR", locale }),
      ).toEqual({
        status: "valid",
        payload: { defaultHourlyRate: cents(123_450) },
      });
    }

    for (const locale of ["en", "cs", "de", "fr", "ar-u-nu-arab"]) {
      for (const trimmedInput of ["150,,50", "150..50", "1e3", "-0,001"]) {
        expect(
          buildContactRatePayload({ trimmedInput, currency: "EUR", locale }),
        ).toEqual({ status: "invalid" });
      }
    }
  });

  for (const { currency, text, minorUnits, zeroText } of [
    { currency: "EUR", text: "150.50", minorUnits: 15_050, zeroText: "0.00" },
    { currency: "JPY", text: "150", minorUnits: 150, zeroText: "0" },
    {
      currency: "KWD",
      text: "150.500",
      minorUnits: 150_500,
      zeroText: "0.000",
    },
  ]) {
    test(`${currency} displays and saves major units`, () => {
      const displayed = contactRateInput(minorUnits, currency, "en");
      expect(displayed).toBe(text);
      expect(
        buildContactRatePayload({
          locale: "en",
          trimmedInput: displayed ?? "",
          currency,
        }),
      ).toEqual({
        status: "valid",
        payload: { defaultHourlyRate: cents(minorUnits) },
      });
      expect(contactRateInput(0, currency, "en")).toBe(zeroText);
    });
  }

  test("a saved rate redisplays in the locale it is edited in", () => {
    const displayed = contactRateInput(150_500, "KWD", "sk");
    expect(displayed).toBe("150,500");
    expect(
      buildContactRatePayload({
        locale: "sk",
        trimmedInput: displayed ?? "",
        currency: "KWD",
      }),
    ).toEqual({
      status: "valid",
      payload: { defaultHourlyRate: cents(150_500) },
    });
  });

  test("a rate as the row shows it is already as stored", async () => {
    await assertProperty(
      "a rate as the row shows it is already as stored",
      fc.property(
        fc.integer({ min: 0, max: 100_000_000 }),
        fc.constantFrom("EUR", "JPY", "KWD"),
        fc.constantFrom("en", "cs", "de", "fr", "ar", "pl"),
        (amount, currency, locale) => {
          const shown = contactRateInput(amount, currency, locale) ?? "";
          expect(
            draftAsStored({
              field: "defaultHourlyRate",
              draft: ` ${shown} `,
              currency,
              locale,
            }),
          ).toBe(shown);
        },
      ),
    );
  });

  test("requires currency for a nonempty rate and allows clearing", () => {
    expect(contactRateInput(15_050, null, "en")).toBeNull();
    expect(contactRateInput(null, "EUR", "en")).toBeNull();
    expect(
      buildContactRatePayload({
        locale: "en",
        trimmedInput: "150.50",
        currency: null,
      }),
    ).toEqual({ status: "invalid" });
    for (const currency of [null, "EUR", "JPY", "KWD"]) {
      expect(
        buildContactRatePayload({ locale: "en", trimmedInput: "", currency }),
      ).toEqual({
        status: "valid",
        payload: { defaultHourlyRate: null },
      });
    }
  });

  test("refuses negative amounts before currency rounding", () => {
    for (const currency of ["EUR", "JPY", "KWD"]) {
      for (const trimmedInput of ["-0", "-0.001", "-0.0001"]) {
        expect(
          buildContactRatePayload({ locale: "en", trimmedInput, currency }),
        ).toEqual({
          status: "invalid",
        });
      }
    }
  });

  test("refuses invalid, negative and unsafe amounts", () => {
    for (const trimmedInput of [
      "oops",
      "12oops",
      "-1",
      "9007199254740992",
      "Infinity",
    ]) {
      expect(
        buildContactRatePayload({
          locale: "en",
          trimmedInput,
          currency: "EUR",
        }),
      ).toEqual({ status: "invalid" });
    }
  });
});
