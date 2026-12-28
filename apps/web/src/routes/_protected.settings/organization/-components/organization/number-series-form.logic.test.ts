import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { NUMBER_SERIES_DOCUMENT_TYPES } from "@stll/api-contract/billing";

import type { NumberSeries } from "@/lib/organization/number-series";
import { toSafeId } from "@/lib/safe-id";

import {
  DEFAULT_NUMBER_SERIES_PATTERN,
  NUMBER_SERIES_PADDING_OPTIONS,
  numberSeriesDraft,
  numberSeriesFormSchema,
  numberSeriesPatch,
} from "./number-series-form.logic";

const schema = numberSeriesFormSchema({
  required: "Required",
  invalidField: "Invalid field",
  invalidNextSequence: "Invalid next number",
});
const raw = {
  name: " Main invoices ",
  documentType: "invoice",
  pattern: DEFAULT_NUMBER_SERIES_PATTERN,
  padding: 4,
  sellerProfileId: null,
  nextSequence: "",
} satisfies v.InferInput<typeof schema>;
const original = {
  id: toSafeId<"numberSeries">("series-main"),
  name: "Main invoices",
  documentType: "invoice",
  pattern: DEFAULT_NUMBER_SERIES_PATTERN,
  padding: 4,
  sellerProfileId: toSafeId<"sellerProfile">("seller-main"),
  isDefault: false,
  createdAt: "2026-09-30T12:00:00Z",
  updatedAt: "2026-09-30T12:00:00Z",
} satisfies NumberSeries;

describe("number series form", () => {
  test("normalizes names without interpreting numbering tokens", () => {
    const values = v.parse(schema, {
      ...raw,
      pattern: " PREFIX-{CUSTOM}-{SEQ} ",
    });
    expect(values).toEqual({
      name: "Main invoices",
      documentType: "invoice",
      pattern: "PREFIX-{CUSTOM}-{SEQ}",
      padding: 4,
    });
  });

  test("sends a selected seller and omits the organization-wide assignment", () => {
    expect(
      v.parse(schema, { ...raw, sellerProfileId: " seller-main " }),
    ).toEqual({
      name: "Main invoices",
      documentType: "invoice",
      pattern: DEFAULT_NUMBER_SERIES_PATTERN,
      padding: 4,
      sellerProfileId: toSafeId<"sellerProfile">("seller-main"),
    });
    for (const sellerProfileId of [null, "", "  "]) {
      expect(
        Object.hasOwn(
          v.parse(schema, { ...raw, sellerProfileId }),
          "sellerProfileId",
        ),
      ).toBe(false);
    }
  });

  test("enforces only API field bounds and document types", () => {
    expect(
      v.is(schema, { ...raw, name: "Ř".repeat(128), pattern: "Ř".repeat(128) }),
    ).toBe(true);
    for (const padding of [0, 7, 1.5]) {
      expect(() => v.parse(schema, { ...raw, padding })).toThrow(
        "Invalid field",
      );
    }
    expect(NUMBER_SERIES_PADDING_OPTIONS).toEqual([1, 2, 3, 4, 5, 6]);
    for (const padding of NUMBER_SERIES_PADDING_OPTIONS) {
      expect(v.parse(schema, { ...raw, padding }).padding).toBe(padding);
    }
    expect(() => v.parse(schema, { ...raw, name: "  " })).toThrow("Required");
    expect(() => v.parse(schema, { ...raw, name: "x".repeat(129) })).toThrow(
      "Invalid field",
    );
    for (const pattern of ["1234", "x".repeat(129)]) {
      expect(() => v.parse(schema, { ...raw, pattern })).toThrow(
        "Invalid field",
      );
    }
    for (const documentType of NUMBER_SERIES_DOCUMENT_TYPES) {
      expect(v.parse(schema, { ...raw, documentType }).documentType).toBe(
        documentType,
      );
    }
    expect(
      v.safeParse(schema, { ...raw, documentType: "receipt" }).success,
    ).toBe(false);
  });
});

describe("next number", () => {
  test("a typed number is sent, an empty field keeps the count", () => {
    const keeps = v.parse(schema, { ...raw, nextSequence: "  " });
    expect(Object.hasOwn(keeps, "nextSequence")).toBe(false);
    const next = v.parse(schema, {
      ...raw,
      sellerProfileId: original.sellerProfileId,
      nextSequence: " 0125 ",
    });
    expect(next.nextSequence).toBe(125);
    expect(numberSeriesPatch({ original, next })).toEqual({
      nextSequence: 125,
    });
    expect(
      v.parse(schema, { ...raw, nextSequence: "2147483647" }).nextSequence,
    ).toBe(2_147_483_647);
    for (const nextSequence of [
      "0",
      "2147483648",
      "12345678901",
      "-1",
      "1.5",
      "2026-5",
    ]) {
      expect(() => v.parse(schema, { ...raw, nextSequence })).toThrow(
        "Invalid next number",
      );
    }
  });

  test("the preview needs everything the number is made of, and not the name", () => {
    expect(numberSeriesDraft(schema, { ...raw, name: "" }, undefined)).toEqual({
      documentType: "invoice",
      pattern: DEFAULT_NUMBER_SERIES_PATTERN,
      padding: 4,
    });
    expect(
      numberSeriesDraft(schema, { ...raw, nextSequence: "9" }, original.id),
    ).toEqual({
      documentType: "invoice",
      pattern: DEFAULT_NUMBER_SERIES_PATTERN,
      padding: 4,
      nextSequence: 9,
      numberSeriesId: original.id,
    });
    for (const unfinished of [
      { ...raw, pattern: "{YYYY}" },
      { ...raw, nextSequence: "x" },
    ]) {
      expect(numberSeriesDraft(schema, unfinished, undefined)).toBeNull();
    }
  });
});

describe("number series edits", () => {
  test("omits unchanged pattern and padding when changing only the name", () => {
    const next = v.parse(schema, {
      ...raw,
      name: "Renamed invoices",
      sellerProfileId: original.sellerProfileId,
    });
    expect(numberSeriesPatch({ original, next })).toEqual({
      name: "Renamed invoices",
    });
    expect(
      numberSeriesPatch({ original, next: { ...next, name: original.name } }),
    ).toEqual({});
  });

  test("keeps an existing seller assignment and sends changed padding and pattern", () => {
    const next = v.parse(schema, {
      ...raw,
      sellerProfileId: original.sellerProfileId,
      padding: 1,
      pattern: "{YY}-{SEQ}",
    });
    expect(numberSeriesPatch({ original, next })).toEqual({
      padding: 1,
      pattern: "{YY}-{SEQ}",
    });
  });
});

test("seller edits distinguish unchanged, another seller, and organization-wide scope", () => {
  const sellerProfileId = toSafeId<"sellerProfile">("seller-other");
  const other = v.parse(schema, { ...raw, sellerProfileId });
  expect(numberSeriesPatch({ original, next: other })).toEqual({
    sellerProfileId,
  });
  const all = v.parse(schema, raw);
  expect(numberSeriesPatch({ original, next: all })).toEqual({
    sellerProfileId: null,
  });
  expect(
    numberSeriesPatch({
      original: { ...original, sellerProfileId: null },
      next: all,
    }),
  ).toEqual({});
  expect(
    numberSeriesPatch({
      original: { ...original, sellerProfileId: null },
      next: other,
    }),
  ).toEqual({ sellerProfileId });
});
