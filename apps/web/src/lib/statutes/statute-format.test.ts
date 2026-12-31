import { describe, expect, test } from "bun:test";
import { createFormatter } from "use-intl/core";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";

import {
  formatStatedWindow,
  formatValidityRange,
} from "@/lib/statutes/statute-format";

const format = createFormatter({ locale: "cs", timeZone: "UTC" });

const OPEN_ENDED = "současnost";

const NOT_STATED = "datum konce neuvedeno";
const endLabels = {
  open: OPEN_ENDED,
  "not-stated": NOT_STATED,
  "stated-until": (date: string, from: string | null) =>
    from === null ? `uvedeno do ${date}` : `od ${from}, uvedeno do ${date}`,
};

const endOn = (versionValidTo: string | null) =>
  legislationWindowEnd({
    versionValidTo,
    windowDispositionBasis: null,
    claimCutoff: null,
  });

const range = (validFrom: string | null, validTo: string | null): string =>
  formatValidityRange({ format, endLabels, validFrom, end: endOn(validTo) });

// The formatted day alone: an open-ended window minus its open end.
const day = (date: string): string =>
  range(date, null).replace(` – ${OPEN_ENDED}`, "");

describe("formatValidityRange", () => {
  test("closes a window on its last day in force, not the next version's first", () => {
    expect(range("2026-01-01", "2027-01-01")).toBe(
      `${day("2026-01-01")} – ${day("2026-12-31")}`,
    );
  });

  test("steps back across a month and a leap day", () => {
    expect(range("2024-01-01", "2024-03-01").split(" – ")[1]).toBe(
      day("2024-02-29"),
    );
  });

  test("names no last day for a window that ends on or before its start", () => {
    for (const end of ["1953-06-30", "1953-06-29"]) {
      expect(range("1953-06-30", end)).toBe(
        `${day("1953-06-30")} – ${NOT_STATED}`,
      );
    }
    expect(range("1953-06-30", "1953-07-01")).toBe(
      `${day("1953-06-30")} – ${day("1953-06-30")}`,
    );
  });

  test("leaves an open-ended window open", () => {
    expect(range("2026-01-01", null).endsWith(OPEN_ENDED)).toBe(true);
  });
});

describe("formatStatedWindow", () => {
  const stated = (validFrom: string | null, validTo: string | null): string =>
    formatStatedWindow({ format, endLabels, validFrom, end: endOn(validTo) });

  test("shows both stored boundaries as stated, never a stepped-back end", () => {
    expect(stated("2022-01-01", "2023-01-01")).toBe(
      `${day("2022-01-01")} – ${day("2023-01-01")}`,
    );
  });

  test("keeps a zero-length window on the one day the publisher stated", () => {
    const window = stated("2022-01-01", "2022-01-01");
    expect(window).not.toContain(day("2021-12-31"));
    expect(window).toBe(`${day("2022-01-01")} – ${day("2022-01-01")}`);
  });

  test("leaves an open end open", () => {
    expect(stated("2022-01-01", null)).toBe(
      `${day("2022-01-01")} – ${OPEN_ENDED}`,
    );
  });
});

describe("an end the source does not state", () => {
  const end = legislationWindowEnd({
    versionValidTo: null,
    windowDispositionBasis: "missing-end",
    claimCutoff: null,
  });

  test("is named so in either form, and never reads as open", () => {
    for (const formatWindow of [formatStatedWindow, formatValidityRange]) {
      expect(
        formatWindow({ format, endLabels, validFrom: "2004-01-22", end }),
      ).toBe(`${day("2004-01-22")} – ${NOT_STATED}`);
    }
  });
});

test("a stated limit is printed on the same day in both forms", () => {
  const end = legislationWindowEnd({
    versionValidTo: null,
    claimCutoff: "2024-03-01",
    windowDispositionBasis: null,
  });
  for (const render of [formatStatedWindow, formatValidityRange]) {
    expect(render({ format, endLabels, validFrom: "2024-01-01", end })).toBe(
      `od ${day("2024-01-01")}, uvedeno do ${day("2024-03-01")}`,
    );
  }
});
