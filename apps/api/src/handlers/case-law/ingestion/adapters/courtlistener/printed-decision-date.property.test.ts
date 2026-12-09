import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import type { Block, ParagraphRole } from "@stll/legal-ast/document-ast";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import {
  chooseDecisionDate,
  DECISION_DATE_KEPT_REASON,
} from "./printed-decision-date";

/**
 * Generated front matter. The oracle decides from the generated structure
 * (which lines are labelled, which date each states, whether each is clean),
 * never by reading the printed text back.
 */
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;
const SHORT = [
  "Jan.",
  "Feb.",
  "Mar.",
  "Apr.",
  "May",
  "June",
  "July",
  "Aug.",
  "Sept.",
  "Oct.",
  "Nov.",
  "Dec.",
] as const;
const LABELS = [
  "Decided",
  "Filed",
  "Opinion filed",
  "Decided and Filed",
  "Date Filed:",
] as const;

const day = fc
  .record({
    year: fc.integer({ min: 1900, max: 2020 }),
    month: fc.integer({ min: 1, max: 12 }),
    day: fc.integer({ min: 1, max: 28 }),
  })
  .map((parts) => Temporal.PlainDate.from(parts));

type Line =
  | { kind: "labelled"; date: Temporal.PlainDate; clean: boolean; text: string }
  | { kind: "other"; text: string };

const writtenDate = (date: Temporal.PlainDate, style: number) => {
  switch (style % 3) {
    case 0:
      return `${MONTHS[date.month - 1]} ${date.day}, ${date.year}`;
    case 1:
      return `${SHORT[date.month - 1]} ${date.day}, ${date.year}`;
    default:
      return `${String(date.month).padStart(2, "0")}/${String(date.day).padStart(2, "0")}/${date.year}`;
  }
};

const line: fc.Arbitrary<Line> = fc.oneof(
  fc
    .record({
      label: fc.constantFrom(...LABELS),
      date: day,
      style: fc.nat(2),
      dot: fc.boolean(),
      // An unclean line carries a second statement after its date.
      clean: fc.boolean(),
    })
    .map(({ label, date, style, dot, clean }) => ({
      kind: "labelled" as const,
      date,
      clean,
      text: `${label} ${writtenDate(date, style)}${dot ? "." : ""}${clean ? "" : " Rehearing Denied"}`,
    })),
  fc
    .constantFrom(
      "Argued Oct. 3, 1990.",
      "Submitted May 4, 1992",
      "Rehearing Denied Dec. 5, 1955.",
      "United States Court of Appeals",
      "Nos. 22154, 22442.",
    )
    .map((text) => ({ kind: "other" as const, text })),
);

const frontMatter = (lines: readonly Line[], role: ParagraphRole): Block[] =>
  lines.length === 0
    ? []
    : [
        {
          type: "paragraph",
          id: "cl-headmatter-b1",
          anchorId: "cl-headmatter-p1",
          role,
          inlines: [
            { type: "text", text: lines.map((l) => l.text).join("\n") },
          ],
          plainText: lines.map((l) => l.text).join("\n"),
        },
      ];

const oracle = (lines: readonly Line[], filed: Temporal.PlainDate) => {
  const labelled = lines.filter((l) => l.kind === "labelled");
  if (labelled.length === 0) {
    return { date: filed.toString(), reason: "no-printed-line" };
  }
  if (labelled.some((l) => !l.clean)) {
    return { date: filed.toString(), reason: "unclean-printed-line" };
  }
  const days = new Set(labelled.map((l) => l.date.toString()));
  if (days.size > 1) {
    return { date: filed.toString(), reason: "several-printed-dates" };
  }
  const [printed] = labelled;
  if (printed === undefined) {
    return { date: filed.toString(), reason: "no-printed-line" };
  }
  if (Temporal.PlainDate.compare(printed.date, filed) > 0) {
    return { date: filed.toString(), reason: "after-date-filed" };
  }
  if (Temporal.PlainDate.compare(printed.date.add({ years: 1 }), filed) < 0) {
    return { date: filed.toString(), reason: "over-a-year-before-date-filed" };
  }
  return { date: printed.date.toString(), reason: null };
};

test(
  "the shown date is the one clean printed date that fits date_filed, else date_filed",
  () => {
    assertProperty(
      "the shown date is the one clean printed date that fits date_filed, else date_filed",
      fc.property(
        fc.array(line, { maxLength: 4 }).chain((lines) => {
          const printed = lines.find((l) => l.kind === "labelled");
          // A date_filed around a printed date exercises both guards' edges.
          const near =
            printed?.kind === "labelled"
              ? [
                  fc
                    .integer({ min: -800, max: 800 })
                    .map((offset) => printed.date.add({ days: offset })),
                  fc
                    .constantFrom(-1, 0, 1)
                    .map((offset) =>
                      printed.date.add({ years: 1 }).add({ days: offset }),
                    ),
                ]
              : [];
          return fc.tuple(
            fc.constant(lines),
            fc.oneof(day, ...near),
            fc.boolean(),
          );
        }),
        ([lines, filed, repeated]) => {
          // A caption printed twice repeats its lines.
          const printed = repeated ? [...lines, ...lines] : lines;
          const choice = chooseDecisionDate({
            blocks: frontMatter(printed, "front-matter"),
            dateFiled: filed.toString(),
          });
          const expected = oracle(printed, filed);
          expect(choice.date).toBe(expected.date);
          expect(choice.source === "date-filed" ? choice.reason : null).toBe(
            expected.reason,
          );
        },
      ),
    );
  },
  propertyTestTimeout(10_000),
);

describe("printed decision dates outside the front matter", () => {
  test("a labelled line in the opinion body is not read", () => {
    const choice = chooseDecisionDate({
      blocks: frontMatter(
        [
          {
            kind: "labelled",
            date: Temporal.PlainDate.from("1950-01-16"),
            clean: true,
            text: "Decided January 16, 1950.",
          },
        ],
        "majority",
      ),
      dateFiled: "1950-02-13",
    });
    expect(choice).toEqual({
      source: "date-filed",
      date: "1950-02-13",
      reason: DECISION_DATE_KEPT_REASON.NO_PRINTED_LINE,
    });
  });

  test("a printed date with no valid date_filed keeps date_filed absent", () => {
    const choice = chooseDecisionDate({
      blocks: frontMatter(
        [
          {
            kind: "labelled",
            date: Temporal.PlainDate.from("1950-01-16"),
            clean: true,
            text: "Decided January 16, 1950.",
          },
        ],
        "front-matter",
      ),
      dateFiled: undefined,
    });
    expect(choice).toEqual({
      source: "date-filed",
      date: undefined,
      reason: DECISION_DATE_KEPT_REASON.NO_DATE_FILED,
    });
  });

  test("an impossible printed day is not clean", () => {
    const choice = chooseDecisionDate({
      blocks: frontMatter(
        [{ kind: "other", text: "Decided February 30, 1950." }],
        "front-matter",
      ),
      dateFiled: "1950-03-13",
    });
    expect(choice.source === "date-filed" && choice.reason).toBe(
      DECISION_DATE_KEPT_REASON.UNCLEAN_PRINTED_LINE,
    );
  });
});
