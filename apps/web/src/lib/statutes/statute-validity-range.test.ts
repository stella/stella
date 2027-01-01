import { describe, expect, test } from "bun:test";
import { createFormatter } from "use-intl/core";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";

import { formatValidityRange } from "@/lib/statutes/statute-validity-range";

const format = createFormatter({ locale: "cs", timeZone: "UTC" });

const OPEN_ENDED = "současnost";

const NOT_STATED = "datum konce neuvedeno";
const endLabels = {
  open: OPEN_ENDED,
  "not-stated": NOT_STATED,
  "stated-until": (date: string, from: string | null) =>
    from === null ? `uvedeno do ${date}` : `od ${from}, uvedeno do ${date}`,
  "force-unknown": (from: string) => `není známo, zda je od ${from} účinné`,
};

const endOn = (versionValidTo: string | null) =>
  legislationWindowEnd({
    versionValidTo,
    windowDispositionBasis: null,
    claimCutoff: null,
  });

const LABELS = {
  format,
  endLabels,
  expression: {
    expressionKind: "consolidation",
    windowDisposition: "effective",
  },
} as const;

const range = (validFrom: string | null, validTo: string | null): string =>
  formatValidityRange({ ...LABELS, validFrom, end: endOn(validTo) });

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

  test.each(["1953-06-30", "1953-06-29"])(
    "a window from 1953-06-30 that ends before %s has no last day, only stated dates",
    (validTo) => {
      expect(range("1953-06-30", validTo)).toBe(
        `${day("1953-06-30")} – ${NOT_STATED}`,
      );
      for (const kind of [
        { windowDisposition: "withdrawn" },
        { windowDisposition: "invalid-window" },
        { windowDisposition: "never-in-force" },
        { expressionKind: "promulgated" },
      ] as const) {
        expect(
          formatValidityRange({
            ...LABELS,
            expression: { ...LABELS.expression, ...kind },
            validFrom: "1953-06-30",
            end: endOn(validTo),
          }),
        ).toBe(`${day("1953-06-30")} – ${day(validTo)}`);
      }
    },
  );

  test("closes a one-day window on its one day", () => {
    expect(range("1953-06-30", "1953-07-01")).toBe(
      `${day("1953-06-30")} – ${day("1953-06-30")}`,
    );
  });

  test("leaves an open-ended window open", () => {
    expect(range("2026-01-01", null).endsWith(OPEN_ENDED)).toBe(true);
  });
});

describe("an end the source does not state", () => {
  const end = legislationWindowEnd({
    versionValidTo: null,
    windowDispositionBasis: "missing-end",
    claimCutoff: null,
  });

  test("is named so, and never reads as open", () => {
    expect(
      formatValidityRange({ ...LABELS, validFrom: "2004-01-22", end }),
    ).toBe(`${day("2004-01-22")} – ${NOT_STATED}`);
  });
});

test.each([
  ["2027-01-01", "2026-12-31"],
  ["2024-03-01", "2024-02-29"],
  ["2025-03-01", "2025-02-28"],
])(
  "a claim that ends before %s is printed on its last day",
  (claimCutoff, lastDay) => {
    const end = legislationWindowEnd({
      versionValidTo: null,
      claimCutoff,
      windowDispositionBasis: null,
    });
    expect(
      formatValidityRange({ ...LABELS, validFrom: "2024-01-01", end }),
    ).toBe(`od ${day("2024-01-01")}, uvedeno do ${day(lastDay)}`);
    expect(formatValidityRange({ ...LABELS, validFrom: null, end })).toBe(
      `uvedeno do ${day(lastDay)}`,
    );
    expect(range("2024-01-01", claimCutoff)).toBe(
      `${day("2024-01-01")} – ${day(lastDay)}`,
    );
  },
);

test("a claim that ends on or before the start leaves force unknown from the start", () => {
  const claimUntil = (claimCutoff: string) =>
    legislationWindowEnd({
      versionValidTo: null,
      claimCutoff,
      windowDispositionBasis: null,
    });
  for (const claimCutoff of ["2017-01-01", "2016-12-31", "2010-05-05"]) {
    const end = claimUntil(claimCutoff);
    expect(
      formatValidityRange({ ...LABELS, validFrom: "2017-01-01", end }),
    ).toBe(`není známo, zda je od ${day("2017-01-01")} účinné`);
  }
  expect(
    formatValidityRange({
      ...LABELS,
      validFrom: "2017-01-01",
      end: claimUntil("2017-01-02"),
    }),
  ).toBe(`od ${day("2017-01-01")}, uvedeno do ${day("2017-01-01")}`);
});

test("a day that is no date is printed as a dash", () => {
  const claimed = legislationWindowEnd({
    versionValidTo: null,
    claimCutoff: "2024-02-30",
    windowDispositionBasis: null,
  });
  for (const end of [endOn("2024-02-30"), claimed]) {
    expect(
      formatValidityRange({ ...LABELS, validFrom: "2024-01-01", end }),
    ).toContain("—");
  }
});
