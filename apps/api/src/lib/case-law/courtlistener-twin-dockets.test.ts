import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  CLOSING_CODES,
  COMPANION_LABELS,
  DISTRICT_CODES,
  DOCKET_LABELS,
  FOLLOWING_CODES,
  INNER_CODES,
  LABEL_WORDS_MAX,
  OPENING_CODES,
  SELF_EVIDENT_OPENING_CODES,
  SERIES_SPELLINGS,
  SPACED_CODES,
  UNLABELLED_CODES,
} from "@/api/lib/case-law/courtlistener-docket-codes";
import {
  areDocketCandidates,
  docketsDiffer,
  docketsForbidMerge,
  docketsProveOne,
  twinDocketOf as docketOf,
} from "@/api/lib/case-law/courtlistener-twin-dockets";

/** A docket of no known decision year, unless a test is about the year. */
const twinDocketOf = (
  docketNumber: string | null,
  decisionYear: number | null = null,
) => docketOf(docketNumber, decisionYear);

type Relation = "proof" | "differ" | "open";

const relationOf = (left: string, right: string): Relation => {
  const [one, other] = [twinDocketOf(left), twinDocketOf(right)];
  if (docketsDiffer(one, other)) {
    return "differ";
  }
  return docketsProveOne(one, other) ? "proof" : "open";
};

const isCandidate = (left: string, right: string): boolean =>
  areDocketCandidates(twinDocketOf(left), twinDocketOf(right));

/** The dockets are part of both sides, so a failure names them. */
const expectRelation = (left: string, right: string, relation: Relation) => {
  expect([left, right, relationOf(left, right)]).toEqual([
    left,
    right,
    relation,
  ]);
  expect([right, left, relationOf(right, left)]).toEqual([
    right,
    left,
    relation,
  ]);
};

const expectRelations = (
  rows: readonly (readonly [string, string, Relation])[],
) => {
  for (const row of rows) {
    expectRelation(...row);
  }
};

/** Labels under which "21,000" is one number. */
const NUMBER_LABELS = [
  "No. ",
  "no ",
  "No.",
  "Docket No. ",
  "Case No. ",
  "Appeal No. ",
  "Number ",
] as const;
const SINGLE_LABELS = [...NUMBER_LABELS, "Docket "] as const;
const PLURAL_LABELS = [
  "Nos. ",
  "Docket Nos. ",
  "Case Nos. ",
  "Appeals ",
] as const;

/**
 * A docket number by its parts, so what two of them say of each other is
 * known without reading their text: office 1, 1996, a series, number 21000.
 */
type Parts = {
  readonly office: number | null;
  readonly year: number | null;
  readonly series: string;
  readonly main: number;
};
const parts = fc
  .record({
    isYearLike: fc.boolean(),
    main: fc.integer({ max: 21_005, min: 21_000 }),
    office: fc.constantFrom(null, null, 1),
    series: fc.constantFrom("", "", "cv", "cr"),
    year: fc.constantFrom(null, 96, 97),
  })
  .map(({ isYearLike, main, office, series, year }): Parts => ({
    // Number 1821 of 1996. By itself it would be a year.
    main: isYearLike && year !== null ? main - 19_179 : main,
    // "1-21000" may be a range.
    office: year === null ? null : office,
    series,
    year,
  }));

type Style = {
  readonly dash: string;
  /** What the year is printed with: "96", "1896" or "1996". */
  readonly century: "" | "18" | "19";
  readonly isUpper: boolean;
  readonly zeros: number;
};
const style = fc.record({
  dash: fc.constantFrom("-", "\u2013", "\u2014", "--"),
  century: fc.constantFrom("", "18", "19"),
  isUpper: fc.boolean(),
  zeros: fc.integer({ max: 2, min: 0 }),
});

type Printed = readonly [Parts, Style];
const printedNumber = fc.tuple(parts, style);

const printNumber = ([
  { main, office, series, year },
  { century, dash, isUpper, zeros },
]: Printed): string =>
  [
    ...(office === null ? [] : [`${office}`]),
    ...(year === null ? [] : [`${century}${year}`]),
    ...(series === "" ? [] : [isUpper ? series.toUpperCase() : series]),
    `${"0".repeat(zeros)}${main}`,
  ].join(dash);

/** The same parts, the year as long in both. */
const isOneNumber = (
  [left, leftStyle]: Printed,
  [right, rightStyle]: Printed,
): boolean =>
  left.main === right.main &&
  left.office === right.office &&
  left.series === right.series &&
  left.year === right.year &&
  (left.year === null || leftStyle.century === rightStyle.century);

/** The digits are alike; one copy may leave out its series or its century. */
const mayBeOneNumber = (
  [left, leftStyle]: Printed,
  [right, rightStyle]: Printed,
): boolean =>
  left.main === right.main &&
  left.office === right.office &&
  left.year === right.year &&
  (left.year === null ||
    leftStyle.century === "" ||
    rightStyle.century === "" ||
    leftStyle.century === rightStyle.century) &&
  (left.series === right.series || left.series === "" || right.series === "");

/** A number that by itself is surely a docket's: 1821 may be a year, 01821 not. */
const isTelling = ([{ main }, { zeros }]: Printed): boolean =>
  main >= 21_000 || zeros > 0;

/** A docket inside the grammar, with the numbers it is printed from. */
type Inside = {
  readonly isLabelled: boolean;
  readonly numbers: readonly Printed[];
  readonly term: string | null;
  readonly text: string;
};
const inside = fc
  .record({
    closing: fc.constantFrom("", "."),
    hasThousands: fc.boolean(),
    label: fc.constantFrom("", ...SINGLE_LABELS),
    numbers: fc.array(printedNumber, { maxLength: 3, minLength: 1 }),
    plural: fc.constantFrom("", ...PLURAL_LABELS),
    separator: fc.constantFrom(", ", "; "),
    // What stands before the last number of a list, where it is another.
    lastSeparator: fc.constantFrom(null, " and ", " & ", ", and ", ", & "),
    term: fc.constantFrom(null, 1997, 1998),
    // A term as printed, and what it says.
    termName: fc.constantFrom<readonly [string, string]>(
      ["September Term", "september"],
      ["Sept. Term", "september"],
      ["Spring Term", "spring"],
      ["Fall Term", "fall"],
      ["Term", ""],
    ),
    termPrint: fc.constantFrom<
      (docket: string, name: string, year: number) => string
    >(
      (docket, name, year) => `${docket}, ${name}, ${year}`,
      (docket, name, year) => `${name} ${year}, ${docket}`,
    ),
  })
  .map(
    ({
      closing,
      hasThousands,
      label,
      lastSeparator,
      numbers,
      plural,
      separator,
      term,
      termName: [termText, termSays],
      termPrint,
    }): Inside => {
      const printed = numbers.map(printNumber);
      const list = [printed.slice(0, -1).join(separator), printed.at(-1) ?? ""]
        .filter((each) => each !== "")
        .join(lastSeparator ?? separator);
      if (numbers.length > 1 || label === "") {
        return {
          isLabelled: plural !== "",
          numbers,
          term: null,
          text: `${plural}${list}${closing}`,
        };
      }
      const isGrouped =
        hasThousands &&
        /^[0-9]{5}$/u.test(list) &&
        NUMBER_LABELS.some((each) => each === label);
      const docket = `${label}${isGrouped ? `${list.slice(0, 2)},${list.slice(2)}` : list}`;
      return term === null
        ? {
            isLabelled: true,
            numbers,
            term: null,
            text: `${docket}${closing}`,
          }
        : {
            isLabelled: true,
            numbers,
            term: `${termSays} ${term}`,
            text: `${termPrint(docket, termText, term)}${closing}`,
          };
    },
  );

/** What puts a docket string outside the grammar, whatever else it prints. */
const OUTSIDE = {
  "a bare term and number": (docket) => `${docket}; September Term 1997, 13`,
  "a calendar": (docket) => `Calendar 160, Docket ${docket}`,
  "a calendar after a docket": (docket) =>
    `No. 160, Docket 30630, Calendar ${docket}`,
  "a comma without a space": (docket) => `${docket},21001`,
  "a counter": (docket) => `${docket}_2`,
  "a date": () => "5-12-97",
  "a division": (docket) => `1:${docket}`,
  "a fraction": (docket) => `${docket}\u00BD`,
  "a heading and a second list": (docket) => `${docket} Civil Nos. A-13, 14`,
  "a heading before a label": (docket) => `Civil No. 12, ${docket}`,
  "a label right after a number": (docket) => `${docket} No. 13`,
  "a list in other words": (docket) => `${docket} or 13`,
  "a list in words under a singular label": (docket) => `No. 12 and ${docket}`,
  "a list that closes with a year": (docket) => `12, ${docket}, 1997, 13`,
  "a lone year": () => "1997",
  "the years of a term": () => "1997-98",
  "a mark after a comma": (docket) => `${docket}, Civil`,
  "a mark in parentheses": (docket) => `${docket} (CR)`,
  "a month": () => "Sept-97",
  "a number and its year without a label": () => "45, 1997",
  "a number sign": (docket) => `#${docket}`,
  "a raised digit": (docket) => `${docket}\u00B9`,
  "a range": () => "Nos. 12345-12400",
  "a range in a list": (docket) => `${docket}, 45-46`,
  "a range without an end": (docket) => `${docket} to date`,
  "a range of thousands": () => "Nos. 12,345-12,450",
  "a second label": (docket) => `${docket}; No. 13`,
  "a second term": (docket) =>
    `September Term 1997, ${docket}, October Term 1998`,
  "a series without a label": () => "CR 21000",
  "a heading that names no series": (docket) => `Misc. ${docket}`,
  "a slash": (docket) => `${docket}/46`,
  "an ampersand without spaces": (docket) => `${docket}&13`,
  "an and before a number that is not the last": (docket) =>
    `12 and ${docket}, 13`,
  brackets: (docket) => `[${docket}]`,
  "thousands under a plural label": () => "Nos. 45,580, 45,581",
  "thousands in a list without a label": () => "45,580, 45,581",
} as const satisfies Record<string, (docket: string) => string>;

const outside = fc
  .tuple(fc.constantFrom(...Object.values(OUTSIDE)), inside)
  .map(([wrap, { text }]) => wrap(text.replace(/\.$/u, "")));

/** What two dockets inside the grammar say by their parts, their text unread. */
const expectedOf = (left: Inside, right: Inside): Relation => {
  const isAmong = (
    few: Inside,
    many: Inside,
    isAlike: (one: Printed, other: Printed) => boolean,
  ) =>
    few.numbers.every((one) =>
      many.numbers.some((other) => isAlike(one, other)),
    );
  if (
    !isAmong(left, right, mayBeOneNumber) &&
    !isAmong(right, left, mayBeOneNumber)
  ) {
    return "differ";
  }
  // One list is what is left of the other where some of its numbers go.
  const isPartOf = (
    few: readonly Printed[],
    many: readonly Printed[],
  ): boolean => {
    const [one, ...others] = few;
    return (
      one === undefined ||
      many.some(
        (other, at) =>
          isOneNumber(one, other) && isPartOf(others, many.slice(at + 1)),
      )
    );
  };
  const isOneTerm =
    left.term === null || right.term === null || left.term === right.term;
  // A number both print that is surely a docket's, by itself or by a label.
  const isSure =
    left.isLabelled ||
    right.isLabelled ||
    left.numbers.some((one) =>
      right.numbers.some(
        (other) =>
          isOneNumber(one, other) && (isTelling(one) || isTelling(other)),
      ),
    );
  const isPart =
    isPartOf(left.numbers, right.numbers) ||
    isPartOf(right.numbers, left.numbers);
  return isOneTerm && isSure && isPart ? "proof" : "open";
};

const isForbidden = (
  left: string,
  right: string,
  decisionYear: number | null = null,
): boolean =>
  docketsForbidMerge(
    twinDocketOf(left, decisionYear),
    twinDocketOf(right, decisionYear),
  );

const expectForbidden = (left: string, right: string, expected: boolean) => {
  expect([left, right, isForbidden(left, right)]).toEqual([
    left,
    right,
    expected,
  ]);
  expect([right, left, isForbidden(right, left)]).toEqual([
    right,
    left,
    expected,
  ]);
};

/** A string without the label that opens it and the full stops after its words. */
const unlabelled = (text: string): string =>
  text
    .toLowerCase()
    .replace(
      /^(?:(?:docket|case|appeal)s?\.? ?)?(?:(?:nos?|numbers?)\.? ?)?/u,
      "",
    )
    .replaceAll(/\.(?= |$)/gu, "");

/** Words that name no docket: after a number they are its term or its mark. */
const NO_DOCKETS: ReadonlySet<string> = new Set(["1997", "Civil", "etc."]);

describe("twinDocketOf", () => {
  test("a string outside the grammar neither proves nor tells apart", async () => {
    await assertProperty(
      "a string outside the grammar neither proves nor tells apart",
      fc.property(
        outside,
        fc.oneof(
          outside,
          inside.map(({ text }) => text),
        ),
        (left, right) => {
          // One string may prove a docket, also where one copy labels it.
          fc.pre(unlabelled(left) !== unlabelled(right));
          expectRelation(left, right, "open");
        },
      ),
      { numRuns: 2000 },
    );
  });

  test("each way out of the grammar leaves it, whatever docket it starts from", () => {
    for (const [way, wrap] of Object.entries(OUTSIDE)) {
      for (const docket of [
        "No. 21000",
        "21000",
        "96-21000",
        "No. 96-cv-21000",
      ]) {
        const text = wrap(docket);
        expect([way, text, twinDocketOf(text)?.reading]).toEqual([
          way,
          text,
          null,
        ]);
      }
    }
  });

  test("two dockets inside the grammar say what their numbers and terms say", async () => {
    await assertProperty(
      "two dockets inside the grammar say what their numbers and terms say",
      fc.property(inside, inside, (left, right) => {
        expectRelation(left.text, right.text, expectedOf(left, right));
      }),
      { numRuns: 2000 },
    );
  });

  test("dockets joined in one string never say more than each of them alone", async () => {
    // Every class of part a docket string is made of, also without a label.
    const part = fc.oneof(
      inside.map(({ text }) => text.replace(/\.$/u, "")),
      outside,
      fc.constantFrom(
        "12",
        "13",
        "A-13",
        "21000",
        "September Term 1997, 13",
        "45,580",
        "53,232\u00BD",
        "45,580\u00B9",
        ...NO_DOCKETS,
      ),
    );
    await assertProperty(
      "dockets joined in one string never say more than each of them alone",
      fc.property(
        fc.array(part, { maxLength: 4, minLength: 2 }),
        fc.constantFrom("; ", ", ", " "),
        fc.constantFrom("", ...SINGLE_LABELS),
        printedNumber,
        (joined, separator, label, number) => {
          const other = `${label}${printNumber(number)}`;
          const whole = joined.join(separator);
          const said = relationOf(whole, other);
          const alone = joined
            .filter((each) => !NO_DOCKETS.has(each))
            .map((each) => relationOf(each, other));
          const isGiven = {
            differ: alone.every((each) => each === "differ"),
            open: true,
            proof: alone.includes("proof"),
          }[said];
          expect({ alone, isGiven, other, said, whole }).toEqual({
            alone,
            isGiven: true,
            other,
            said,
            whole,
          });
        },
      ),
      { numRuns: 3000 },
    );
  });

  test("the same text is proof only with a number that tells a case", () => {
    for (const text of [
      "Nos. 12-cr(L), 13-cr(CON)",
      "Nos. 12 and 13",
      "No. 160, Docket 30630",
      "Civ. A. No. 84-358 AC",
      "S. F. No. 19249",
      "Index No. 154388/15 Appeal No. 12288 Case No. 2019-05102",
      "Motion No. 2020-02877 Case No. 2017-00302",
      "No. 19 Disciplinary Docket No. 3\u2014Supreme Court",
      "No. 72 DB 2001 (No. 26 RST 2001)",
      "Case No.: 2D18-4668",
      // Without a docket label, by a number long enough to need none.
      "CR 96-123",
      "1:96-cv-01234",
      "28,821, 30",
    ]) {
      expectRelations([
        [text, `  ${text.toUpperCase().replace(" ", " \t ")} `, "proof"],
        [text, `${text}, etc.`, "open"],
      ]);
    }
    for (const text of [
      "1997",
      "14",
      "1234",
      "14, 15",
      "September Term 1997",
      "October Term, 1997-98",
      "1997-1998",
      "Sept-97",
      "5-12-97",
      "1997-05-12",
      "CR 12",
      // Headings of orders in many cases, and numbers that may be years.
      "COVID-19 Orders",
      "Order List, 10-2020",
      "COVID-2020",
      "93-2034",
      "CV-13-56",
      "Civil",
      "Docket No.",
      "4,582",
      // The label is another thing's, or hides its number.
      "Book No. 12 (a)",
      "P. No. 12 (a)",
      "Case No. NN-XXXXX-23",
      "No. NN-XXXXX-23 (a)",
      // What heads a string heads many cases, whatever else it prints.
      "Docket No. 12, Page 123",
      "No. 12 (Order List)",
      "Docket 10/25/1997",
      "Docket 10/97",
      // A word or a mark on no list, and a number of something else.
      "No. 12 (In Bank)",
      "No. 173\u00BD",
      "Journal 7, No. 12",
      "Slip Opinion 2020, No. 12",
      "Motion No. 7192",
      "No. 12 and",
      // Codes stand after a number, never before the first label.
      "DB 12, No. 13",
      "12, No. 13 DB",
    ]) {
      expectRelation(text, text, "open");
    }
  });

  test("one string without a docket label proves only by a number that tells a case", async () => {
    expectRelations([
      ["2017 CA 0959", "2017 CA 0959", "proof"],
      ["DA 07-0549", "da 07-0549", "proof"],
      ["ED 97011", "No. ED 97011", "proof"],
      ["2 CA-CIV 4605", "No. 2 CA-CIV 4605", "proof"],
      ["42,317-KA", "No. 42,317-KA", "proof"],
      ["11330-11334", "Nos. 11330-11334", "proof"],
      [
        "Ind No. 1292/18 Appeal No. 16188",
        "Ind. No. 1292/18 Appeal No. 16188",
        "proof",
      ],
      // Another digit, code or word is another string.
      ["2017 CA 0959", "2017 CA 0960", "open"],
      ["ED 97011", "WD 97011", "open"],
      ["C.A. 96-1234", "CA 96-1234", "open"],
      ["11330-11334", "Nos. 11330-11335", "open"],
    ]);
    for (const text of [
      // Short numbers, also many of them, and years.
      ...["388", "48 and 64", "99, 100, 101, 119", "100 101", "8, Orig"],
      ...["91-1981", "1997 CA 1998", "1997 CA 12", "WD 765"],
      // Dates.
      ...["09-1702", "CA 10-2020", "CR 5-12-1997", "Sept. 12345"],
      // Words on no list, codes out of their place, and companions.
      ...["COVID-19 Order 12345", "Order List 12345", "12345, Civil"],
      ...["P 12345", "12345 CA", "B-12345", "Motion No. 16465"],
    ]) {
      expectRelation(text, text, "open");
    }
    const number = fc.integer({ max: 99_999, min: 10_000 });
    const text = fc.oneof(
      fc
        .tuple(fc.constantFrom(...UNLABELLED_CODES), number)
        .map(([code, main]) => `${code.toUpperCase()} ${main}`),
      fc
        .tuple(fc.nat({ max: 99 }), fc.constantFrom(...SPACED_CODES), number)
        .map(([first, code, main]) => `${first} ${code.toUpperCase()} ${main}`),
    );
    await assertProperty(
      "one string without a docket label proves only by a number that tells a case",
      fc.property(text, text, (one, other) => {
        expectRelation(one, `No. ${one}`, "proof");
        expectForbidden(one, other, one !== other);
        // A word on no list heads many cases, whatever number it holds.
        expectForbidden(`Order ${one}`, `Order ${one}`, true);
      }),
    );
  });

  test("a whole date is no docket, whatever labels it and joins it", async () => {
    const pad = fc.boolean();
    const day = fc.integer({ max: 31, min: 1 });
    const year = fc.oneof(
      fc.integer({ max: 2099, min: 1700 }),
      fc.integer({ max: 99, min: 10 }),
    );
    const label = fc.constantFrom(
      ...["", "CV-", "No. CR-", "Docket CV ", ...SINGLE_LABELS],
      ...PLURAL_LABELS,
    );
    const dash = fc.constantFrom("-", "\u2013", "\u2014", "\u2212");
    await assertProperty(
      "a whole date is no docket, whatever labels it and joins it",
      fc.property(
        fc.tuple(label, dash, pad),
        fc.tuple(day, day, year),
        fc.constantFrom("", ".", " (L)", " AC", ", No. 12", "A", "-A", "-CR"),
        fc.boolean(),
        ([before, joint, isPadded], [one, other, of], after, isYearFirst) => {
          const days = [one, other].map((each) =>
            `${each}`.padStart(isPadded ? 2 : 1, "0"),
          );
          // Two digits in front are a day or an office, so a year there is long.
          const date =
            isYearFirst && of > 99 ? [`${of}`, ...days] : [...days, `${of}`];
          const text = `${before}${date.join(joint)}${after}`;
          expectRelation(text, text, "open");
          expectForbidden(text, text, true);
        },
      ),
      { numRuns: 1000 },
    );
    expectRelations([
      ["Docket 10-19-2020", "Docket 10-19-2020", "open"],
      [
        "Docket 10\u201319\u201320 (AM)",
        "Docket 10\u201319\u201320 (AM)",
        "open",
      ],
      ["Docket 10/19/2020A", "Docket 10/19/2020A", "open"],
      // Neither a day nor a year.
      ["No. 1-88-1727", "No. 1-88-1727", "proof"],
      // A series between its groups.
      ["No. 5D03-27", "5D03-27", "proof"],
    ]);
  });

  test("the number of a companion proves nothing until a label names a case", async () => {
    const companion = fc.constantFrom(
      ...["Motion No. ", "County Court Case No. ", "Board File No. "],
      ...["Supreme Court No. ", "MOTION NO."],
    );
    // No year and no part of a date, which would refuse the case label too.
    const count = fc.integer({ max: 99_999, min: 2100 });
    const joint = fc.constantFrom(
      ...[" and ", " and No. ", ", ", ", No. ", "; Nos. ", " & No. "],
      ...[" (L), No. ", " AC and No. ", "/"],
    );
    const other = fc.tuple(joint, count).map((both) => both.join(""));
    const companions = fc
      .tuple(companion, count, fc.array(other, { maxLength: 4 }))
      .map(([label, first, others]) => `${label}${first}${others.join("")}`);
    const explicit = fc.constantFrom("Case No. ", "Docket ", "Index No. ");
    await assertProperty(
      "the number of a companion proves nothing until a label names a case",
      fc.property(companions, explicit, (printed, label) => {
        expectRelation(printed, printed, "open");
        const named = `${printed}; ${label}96-12345`;
        expectRelation(named, named, "proof");
      }),
      { numRuns: 1000 },
    );
    expectRelations([
      ["Motion No. 12 and No. 13", "Motion No. 12 and No. 13", "open"],
      ["No. 12, Motion No. 13", "No. 12, Motion No. 13", "proof"],
    ]);
  });

  test("a word or a code on no list leaves a docket unread, wherever it stands", async () => {
    const listed: ReadonlySet<string> = new Set([
      ...[...OPENING_CODES, ...INNER_CODES, ...CLOSING_CODES],
      ...[...FOLLOWING_CODES, ...SERIES_SPELLINGS.keys(), "and"],
      ...[...UNLABELLED_CODES, ...SPACED_CODES],
      ...[...DOCKET_LABELS, ...COMPANION_LABELS].flatMap((label) =>
        label.split(" "),
      ),
    ]);
    const foreign = fc
      .oneof(
        fc.constantFrom("cal", "pg", "page", "pp", "list", "journal", "vol"),
        fc.constantFrom("xxxxx", "calendar", "opinion", "division", "sept"),
        fc
          .array(fc.integer({ max: 25, min: 0 }), {
            maxLength: 8,
            minLength: 1,
          })
          .map((letters) =>
            String.fromCodePoint(...letters.map((letter) => 97 + letter)),
          ),
      )
      .filter((word) => !listed.has(word));
    const place = fc.constantFrom<(word: string, n: number) => string>(
      (word, n) => `${word}-${n}`,
      (word, n) => `No. ${word}-${n}`,
      (word, n) => `No. 96-${word}-${n}`,
      (word, n) => `No. 96-${n}-${word}`,
      (word, n) => `No. ${n} ${word}`,
      (word, n) => `No. ${n} (${word})`,
      (word, n) => `${word} No. ${n}`,
      (word, n) => `${word} 7, No. ${n}`,
      (word, n) => `Docket ${n}, ${word} No. 7`,
    );
    await assertProperty(
      "a word or a code on no list leaves a docket unread, wherever it stands",
      fc.property(
        place,
        foreign,
        fc.integer({ max: 99_999, min: 100 }),
        fc.boolean(),
        (print, word, number, isUpper) => {
          const printed = print(word, number);
          const text = isUpper ? printed.toUpperCase() : printed;
          expectRelation(text, text, "open");
          // Nor does it prove by what it shares with another docket.
          expectForbidden(`${text}, CV-12345`, text, true);
          expectForbidden(`CV-12345, ${text}`, "CV-12345", true);
        },
      ),
      { numRuns: 2000 },
    );
  });

  test("an opening code proves by itself only where it is listed for that", () => {
    for (const code of OPENING_CODES) {
      const isListed = UNLABELLED_CODES.has(code);
      expectRelations([
        [`${code}-12345`, `${code}-12345`, isListed ? "proof" : "open"],
        [`${code}-12345`, `No. ${code}-12345`, "proof"],
      ]);
    }
  });

  test("the lists hold each word once, in the spelling they are read by", () => {
    const codes = [
      ...[OPENING_CODES, INNER_CODES, CLOSING_CODES, FOLLOWING_CODES],
      ...[SELF_EVIDENT_OPENING_CODES, SPACED_CODES, UNLABELLED_CODES],
    ];
    for (const code of codes.flatMap((list) => [...list])) {
      expect([code, /^[a-z]+$/u.test(code)]).toEqual([code, true]);
      expect([code, SERIES_SPELLINGS.has(code)]).toEqual([code, false]);
    }
    expect(SELF_EVIDENT_OPENING_CODES.isSubsetOf(OPENING_CODES)).toBe(true);
    expect(DOCKET_LABELS.isDisjointFrom(COMPANION_LABELS)).toBe(true);
    for (const label of [...DOCKET_LABELS, ...COMPANION_LABELS]) {
      expect(
        label.length - label.replaceAll(" ", "").length + 1,
      ).toBeLessThanOrEqual(LABEL_WORDS_MAX);
    }
  });

  test("no heading and no month of a year proves a docket, in any decision year", async () => {
    const heading = fc.constantFrom(
      ...["Page", "Pages", "Calendar", "List", "Orders", "Order List", "Part"],
      ...["Panel", "Division", "Div.", "Book", "Volume", "Vol.", "Rule"],
      ...["Journal", "COVID"],
    );
    const label = fc.constantFrom("-", " ", " No. ", " Nos. ", " No", ", No. ");
    const count = fc.integer({ max: 99_999, min: 1 });
    const year = fc.integer({ max: 2099, min: 1700 });
    const month = fc.oneof(
      fc.integer({ max: 12, min: 1 }).map(String),
      fc
        .integer({ max: 12, min: 1 })
        .map((number) => String(number).padStart(2, "0")),
      fc.constantFrom("Oct", "Oct.", "October", "Sept.", "May"),
    );
    const monthOfYear = fc
      .tuple(month, year, fc.constantFrom("-", "/", " ", ", "), fc.boolean())
      .map(([name, of, joint, isYearFirst]) =>
        (isYearFirst ? [of, name] : [name, of]).join(joint),
      );
    const numbered = fc
      .tuple(heading, label, count, fc.option(count))
      .filter(([name, joint]) =>
        // "Journal, No. 5" may be a docket beside a word.
        joint === ", No. " ? !/^(?:Journal|COVID)$/u.test(name) : true,
      )
      .map(([name, joint, from, to]) =>
        [`${name}${joint}${from}`, ...(to === null ? [] : [to])].join("-"),
      );
    const text = fc.oneof(
      numbered,
      numbered.map((printed) => `Order List, ${printed}`),
      // "Journal" and "COVID" beside a labelled docket do it no harm.
      numbered
        .filter((printed) => !/^(?:Journal|COVID)/u.test(printed))
        .map((printed) => `No. 12, ${printed}`),
      monthOfYear.map((printed) => `Order List, ${printed}`),
      monthOfYear.map((printed) => `${printed} Orders`),
      monthOfYear.map((printed) => `Docket ${printed} (a)`),
      monthOfYear.map((printed) => `No. 12 (a), ${printed}`),
    );
    // Years around the printed one, so it stands on both sides of the cutoff.
    const decided = fc.oneof(fc.constant(null), year);
    await assertProperty(
      "no heading and no month of a year proves a docket, in any decision year",
      fc.property(text, decided, decided, (printed, one, other) => {
        const [left, right] = [
          twinDocketOf(printed, one),
          twinDocketOf(printed, other),
        ];
        expect([printed, one, other, docketsProveOne(left, right)]).toEqual([
          printed,
          one,
          other,
          false,
        ]);
        expect(docketsForbidMerge(left, right)).toBe(true);
      }),
      { numRuns: 2000 },
    );
    for (const decisionYear of [null, 1997, 2018, 2019, 2020, 2021]) {
      for (const printed of [
        "Order List, 10-2020",
        "Order List, Page-123",
        "Order List, Pages 123-125",
        "Order List, Page No. 12",
        "Calendar-456",
        "Pages-123",
      ]) {
        const docket = twinDocketOf(printed, decisionYear);
        expect([printed, docketsProveOne(docket, docket)]).toEqual([
          printed,
          false,
        ]);
      }
    }
  });

  test("a few bare digits prove nothing, five prove a docket", () => {
    expectRelations([
      ["1234", "1234", "open"],
      ["12345", "12345", "proof"],
      ["012345", "12345", "proof"],
      ["93CA0457", "93CA0457", "proof"],
      ["12P4", "12P4", "open"],
      // One copy's label, or a hyphen, says what the digits are.
      ["14", "No. 14", "proof"],
      ["14, 15", "Nos. 14, 15", "proof"],
      // A short number or a year after a hyphen is no docket by itself.
      ["A-13", "A-13", "open"],
      ["COVID-19", "COVID-19", "open"],
      ["10-2020", "10-2020", "open"],
      ["93-2034", "93-2034", "open"],
      ["93-2034", "No. 93-2034", "proof"],
      ["A-13", "No. A-13", "proof"],
      ["14, 12345", "14, 12345", "proof"],
      // Two printed numbers are still two.
      ["14", "15", "differ"],
      ["71-1352", "22", "differ"],
    ]);
  });

  test("a bare number that closes with _1 is the number alone", async () => {
    expectRelations([
      ["21000_1", "No. 21000", "proof"],
      ["21000_1", "Nos. 20999, 21000", "proof"],
      ["21000_1", "21000", "proof"],
      ["1234_1", "No. 1234", "proof"],
      ["1234_1", "1234", "open"],
      ["21000_1", "No. 21001", "differ"],
      ["21000_1", "No. 160, Docket 21000", "proof"],
      // A year and a range stay unread.
      ["1951_1", "No. 1951", "open"],
      ["21000-21002_1", "Nos. 21000-21002", "open"],
    ]);
    await assertProperty(
      "a bare number that closes with _1 is the number alone",
      fc.property(printedNumber, (printed) => {
        const number = printNumber(printed);
        const alone = twinDocketOf(number);
        expect(alone?.reading).not.toBeNull();
        expect(twinDocketOf(`${number}_1`)).toEqual(
          // Only the number is the same, not the text.
          alone && { ...alone, tellingText: null },
        );
      }),
    );
  });

  test("a thousands comma or a check digit needs no label where it is the whole string", async () => {
    expectRelations([
      ["28,821", "No. 28,821", "proof"],
      ["28,821", "28821", "proof"],
      ["28,821.", "28,821", "proof"],
      ["4,582", "Docket No. 4,582", "proof"],
      ["28,821", "No. 28,822", "differ"],
      ["63230-8", "No. 63230-8", "proof"],
      ["63230-8", "63230-8", "proof"],
      ["63230-8", "No. 63231-6", "differ"],
      ["63230-8", "No. 63230-6", "differ"],
      // Too few digits alone, and a number that may be two.
      ["4,582", "4,582", "open"],
      ["632-8", "No. 632-8", "open"],
      ["63230-63238", "No. 63230", "open"],
      // Beside anything else the digits may be read in two ways.
      ["28,821, 30", "No. 28,821", "open"],
      ["28,821 Term 1997", "No. 28,821", "open"],
      ["28,821_1", "No. 28,821", "open"],
      ["028,821", "No. 28,821", "open"],
      ["28,82", "No. 28,82", "open"],
    ]);
    const number = fc.integer({ max: 999_999, min: 10_000 });
    const print = fc.constantFrom<(number: number, digit: number) => string>(
      (one) => `${one}`.replace(/(?=[0-9]{3}$)/u, ","),
      (one, digit) => `${one}-${digit}`,
    );
    const digit = fc.integer({ max: 9, min: 0 });
    await assertProperty(
      "a thousands comma or a check digit needs no label where it is the whole string",
      fc.property(
        print,
        fc.tuple(number, digit),
        fc.tuple(number, digit),
        (printed, one, other) => {
          const [left, right] = [printed(...one), printed(...other)];
          expectRelation(left, `No. ${left}`, "proof");
          expectRelation(
            left,
            `No. ${right}`,
            left === right ? "proof" : "differ",
          );
          expect(twinDocketOf(left)?.numbers).toEqual(new Set([`${one[0]}`]));
        },
      ),
    );
  });

  test("beside a calendar number the docket number alone decides", async () => {
    expectRelations([
      ["30630", "No. 160, Docket 30630", "proof"],
      ["No. 30630", "No. 160, Docket No. 30630", "proof"],
      ["30631", "Nos. 160, 161, Dockets 30630, 30631", "proof"],
      ["No. 160, Docket 30630", "Nos. 160, 161, Dockets 30630, 30631", "proof"],
      ["30632", "No. 160, Docket 30630", "differ"],
      ["No. 160, Docket 30630", "No. 160, Docket 30631", "differ"],
      // One docket, heard under two calendar numbers.
      ["No. 160, Docket 30630", "No. 161, Docket 30630", "open"],
      // A short number may be of either kind, whatever its label.
      ["160", "No. 160, Docket 30630", "open"],
      ["161", "Nos. 160, 161, Dockets 30630, 30631", "open"],
      ["162", "No. 160, Docket 30630", "open"],
      ["101", "No. 12, Docket 101", "open"],
      ["Docket 101", "No. 12, Docket 101", "open"],
      // Many numbers under a singular label, and a docket among calendars.
      ["30631", "Nos. 160, 161, Docket 30630, 30631", "open"],
      ["30630", "No. 21000, Docket 30630", "open"],
    ]);
    const docketNumber = fc.oneof(
      fc.integer({ max: 99_999, min: 10_000 }).map(String),
      fc
        .tuple(
          fc.integer({ max: 99, min: 60 }),
          fc.integer({ max: 9999, min: 2100 }),
        )
        .map((groups) => groups.join("-")),
    );
    await assertProperty(
      "beside a calendar number the docket number alone decides",
      fc.property(
        fc.integer({ max: 1799, min: 1 }),
        fc.uniqueArray(docketNumber, { maxLength: 2, minLength: 2 }),
        (calendar, [docket = "", other = ""]) => {
          const whole = `No. ${calendar}, Docket ${docket}`;
          expectRelations([
            [docket, whole, "proof"],
            [`${docket}_1`, whole, "proof"],
            [`No. ${docket}`, whole, "proof"],
            [`Docket ${docket}`, whole, "proof"],
            [other, whole, "differ"],
            [`No. ${calendar}, Docket ${other}`, whole, "differ"],
            [`${calendar}`, whole, "open"],
            [`${calendar}_1`, whole, "open"],
            [`No. ${calendar}`, whole, "open"],
          ]);
          // Unproven is not unseen: the pair is compared, and refused.
          expect(isCandidate(`${calendar}`, whole)).toBe(true);
          expectForbidden(`${calendar}`, whole, true);
        },
      ),
    );
  });

  test("a label that names a series tells the dockets of two series apart", async () => {
    expectRelations([
      ["Civ. No. 3268.", "Civ. No. 3268", "proof"],
      ["Civ.No. 3268", "Civil No. 3268", "proof"],
      ["Cr. No. 3268", "Criminal No. 3,268", "proof"],
      ["Crim. Nos. 3268, 3269", "Crim. No. 3269", "proof"],
      ["Civil Nos. A-13, 14", "No. A-13", "proof"],
      // A copy may leave the series out.
      ["Crim. No. 3268", "3268", "proof"],
      ["Crim. No. 3268", "Docket No. 3268.", "proof"],
      ["Civ. No. 3268", "Crim. No. 3268", "differ"],
      ["Civ. No. 3268", "Civ. No. 3269", "differ"],
      ["Civ. No. 3268", "3269", "differ"],
      // "File" names no series.
      ["File No. 6837.", "File No. 6837", "proof"],
      ["File No. 6837", "Civ. No. 6837", "proof"],
      ["File No. 6837", "File No. 6838", "differ"],
      // Without "No." the word is no label.
      ["Civ. 3268", "Civ. No. 3268", "open"],
      ["File 6837", "File No. 6837", "open"],
      // The letters of a number are no label.
      ["CR 96-123", "Crim. No. 96-123", "open"],
      ["96-cr-123", "Crim. No. 96-123", "open"],
    ]);
    const civil = fc.constantFrom("Civ. ", "Civil ", "CIV.");
    const criminal = fc.constantFrom("Crim. ", "Criminal ", "Cr. ", "CRIM.");
    await assertProperty(
      "a label that names a series tells the dockets of two series apart",
      fc.property(civil, criminal, printedNumber, (one, other, printed) => {
        const docket = `No. ${printNumber(printed)}`;
        expectRelations([
          [`${one}${docket}`, `${one}${docket}`, "proof"],
          [`${one}${docket}`, docket, "proof"],
          [`${other}${docket}`, docket, "proof"],
          [`${one}${docket}`, `${other}${docket}`, "differ"],
        ]);
        expectForbidden(`${one}${docket}`, `${other}${docket}`, true);
      }),
    );
  });

  test("a number, its district and its year name one appeal together", async () => {
    expectRelations([
      ["605 EDA 2018", "605 EDA 2018", "proof"],
      ["1914 EDA 2018", "No. 1914 EDA 2018.", "proof"],
      ["523 EAL 2008", "Appeal No. 0523 eal 2008", "proof"],
      ["605 EDA 2018", "606 EDA 2018", "differ"],
      ["605 EDA 2018", "605 WDA 2018", "differ"],
      ["605 EDA 2018", "605 EDA 2017", "differ"],
      // A part alone may be of another docket.
      ["605 EDA 2018", "No. 605", "open"],
      ["605 EDA 2018", "2018", "open"],
      // A short year, an unknown district, a list and a note stay unread.
      ["605 EDA 18", "605 EDA 18", "open"],
      ["605 XDA 2018", "605 XDA 2018", "open"],
      ["605 EDA 2018, 606 EDA 2018", "605 EDA 2018", "open"],
      ["605 EDA 2018 (Granted)", "605 EDA 2018", "open"],
    ]);
    // No appeal is of a year after its decision.
    expect(twinDocketOf("605 EDA 2018", 2015)?.reading).toBeNull();
    const appeal = fc
      .record({
        district: fc.constantFrom(...DISTRICT_CODES),
        number: fc.integer({ max: 3999, min: 1 }),
        year: fc.integer({ max: 2020, min: 1990 }),
      })
      .map(({ district, number, year }) => ({
        number: `${number}`,
        text: `${number} ${district.toUpperCase()} ${year}`,
      }));
    await assertProperty(
      "a number, its district and its year name one appeal together",
      fc.property(appeal, appeal, ({ number, text }, other) => {
        expectRelation(text, `No. ${text}`, "proof");
        expectRelation(
          text,
          other.text,
          text === other.text ? "proof" : "differ",
        );
        // The year never stands in for the number, however it looks.
        expect(twinDocketOf(text)?.numbers).toEqual(new Set([number]));
      }),
    );
  });

  test("the year of the decision tells the century of a short year", async () => {
    for (const [left, right, decisionYear, relation] of [
      ["2006-1207", "06-1207", 2007, "proof"],
      ["1994-0063", "No. 94-63", 1995, "proof"],
      ["2005-506 & 2006-101", "Nos. 05-506 & 06-101", 2007, "proof"],
      ["1999-CV-123", "99-cv-123", 2003, "proof"],
      ["1906-1207", "06-1207", 2007, "open"],
      ["1906-1207", "06-1207", 1907, "proof"],
      ["2006-1207", "06-1208", 2007, "differ"],
      // Five digits are no year.
      ["No. 02006-1207", "No. 06-1207", 2007, "differ"],
      // Without a decision year nothing tells the century.
      ["2006-1207", "06-1207", null, "open"],
      // Only what opens a number is its year.
      ["No. 45-96", "No. 45-1996", 1997, "open"],
      ["No. 96", "No. 1996", 1997, "open"],
    ] as const) {
      const [one, other] = [
        docketOf(left, decisionYear),
        docketOf(right, decisionYear),
      ];
      expect([
        left,
        right,
        decisionYear,
        docketsProveOne(one, other),
        docketsDiffer(one, other),
      ]).toEqual([
        left,
        right,
        decisionYear,
        relation === "proof",
        relation === "differ",
      ]);
    }
    await assertProperty(
      "the year of the decision tells the century of a short year",
      fc.property(
        fc.integer({ max: 2026, min: 1850 }),
        fc.integer({ max: 98, min: 0 }),
        fc.integer({ max: 4, min: -4 }),
        fc.integer({ max: 99_999, min: 2100 }),
        (decided, age, gap, number) => {
          const filed = decided - age;
          const short = `No. ${`${filed}`.slice(2)}-${number}`;
          const proves = (text: string, year: number) =>
            docketsProveOne(docketOf(short, decided), docketOf(text, year));
          // Labelled, as "2007-2100" alone may be a range of dockets.
          expect(proves(`No. ${filed}-${number}`, decided)).toBe(true);
          expect(proves(`No. ${filed - 100}-${number}`, decided)).toBe(false);
          // One string is one docket, whatever year each copy is filed in.
          expect(proves(short, decided + gap)).toBe(true);
        },
      ),
    );
  });

  test("a bare number that closes with any other counter is unread", async () => {
    await assertProperty(
      "a bare number that closes with any other counter is unread",
      fc.property(
        printedNumber,
        fc.constantFrom(
          (number: string) => `${number}_`,
          (number: string) => `${number}_2`,
          (number: string) => `${number}_01`,
          (number: string) => `${number}_11`,
          (number: string) => `${number}_1.`,
          (number: string) => `${number}_1a`,
          (number: string) => `${number}_1_1`,
          (number: string) => `${number}_1-2`,
          (number: string) => `${number}_1, 13`,
          (number: string) => `${number}_1, 1997`,
          (number: string) => `${number} _1`,
          (number: string) => `No. ${number}_1`,
          (number: string) => `13, ${number}_1`,
        ),
        (printed, close) => {
          const text = close(printNumber(printed));
          expect([text, twinDocketOf(text)?.reading]).toEqual([text, null]);
        },
      ),
    );
  });

  test("a label, a thousands comma and a closing full stop are no part of the number", () => {
    expectRelations([
      ["Docket No. 96-05612", "96-5612", "proof"],
      ["No. 96-5612.", "No. 96-5612", "proof"],
      ["Nos. 12, 13.", "Nos. 12; 13", "proof"],
      ["No. 96-5612..", "No. 96-5612", "open"],
      ["No. 18,935", "No. 18935", "proof"],
      ["No. 18,935", "No. 18,936", "differ"],
      ["No. 18,935", "18,935", "proof"],
      ["No. 18,935", "No. 18-935", "differ"],
      // A labelled number may look like a year; without a label it may be one.
      ["No. 1839", "Docket No. 1839", "proof"],
      ["No. 1839", "No. 1840", "differ"],
      ["No. 1839", "1839", "open"],
      ["No. 1839", "1840", "open"],
    ]);
  });

  test("letters, a suffix or a century that one copy leaves out say nothing", () => {
    expectRelations([
      ["06-3107", "Docket No. 06-3107-cv", "open"],
      ["2006-1207", "06-1207", "open"],
      ["2006-1207", "06-1208", "differ"],
      ["No. 12-345", "No. 12-345-2", "open"],
      ["No. A-13", "No. 13", "open"],
      ["96-cv-12", "96-cr-12", "differ"],
      ["96-civ-123", "96-CV-123", "proof"],
      ["No. 1-234", "No. 12-34", "differ"],
      // Two printed centuries are two years, wherever the year stands.
      ["No. 1896-1234", "No. 1996-1234", "differ"],
      ["No. 1896-1234", "No. 96-1234", "open"],
      ["No. 1-1996-CV-1234", "No. 1-96-CV-1234", "open"],
      ["No. 1-1896-CV-1234", "No. 1-1996-CV-1234", "differ"],
      ["No. 2006-12", "No. 6-12", "differ"],
      // Neither years nor a date.
      ["2007-1821", "2007-1819", "differ"],
      ["1-10-2871", "1-02-2871", "differ"],
      ["1-88-1727", "No. 1-88-1727", "proof"],
      // A day, or the years of a term; a label makes it a number.
      ["1-10-1871", "1-10-1871", "open"],
      ["1997-98", "1997-98", "open"],
      ["No. 1997-98", "No. 1997-98", "proof"],
    ]);
  });

  test("a list proves one docket where it holds the other, and differs where neither may", () => {
    expectRelations([
      ["90-3123, 90-3130", "90-3123", "proof"],
      ["Nos. 09-2016, 09-2249", "09-2016; 09-2249", "proof"],
      // In another order, or with a number printed twice, it is another list.
      ["Nos. 09-2016, 09-2249", "09-2249; 09-2016", "open"],
      ["Nos. 12 and 12", "Nos. 12 and 13", "open"],
      ["Nos. 12 and 12", "No. 12", "proof"],
      ["Nos. 12 and 12", "Nos. 12, 13 and 12", "proof"],
      ["Nos. 12, 13", "Nos. 12, 14", "differ"],
      ["Nos. 12, 13", "Nos. 12, 13, 14", "proof"],
      // A word before the last number is a separator like the others.
      ["Nos. 12 and 13", "Nos. 12, 13", "proof"],
      ["Nos. 12, 13 & 14", "Nos. 12, 13, and 14", "proof"],
      ["Nos. 12, 13, & 14", "No. 13", "proof"],
      ["90-3123 and 90-3130", "90-3123", "proof"],
      ["Nos. 12 and 13", "Nos. 12 and 14", "differ"],
      ["Nos. 12 and 13 and 14", "Nos. 12, 13, 14", "open"],
      ["Nos. 12 and, 13", "Nos. 12, 13", "open"],
      ["Nos. 12 and 45-46", "No. 12", "open"],
      ["No. 12 and 13", "No. 12", "open"],
      ["Nos. 12 and A-13 et al.", "No. 12", "open"],
      ["Nos. 12, A-13", "Nos. 12, 13", "open"],
      // Under a plural label two runs may be a range, also alone.
      ["Nos. 96-5612", "No. 96-5612", "proof"],
      ["Nos. 45-46", "No. 45-46", "open"],
      ["Nos. 12, 45-46", "No. 12", "open"],
      ["Nos. 12,13", "No. 12", "open"],
    ]);
  });

  test("a range proves by the two numbers it prints, and tells nothing apart", async () => {
    expectRelations([
      ["Nos. 71-1110 to 71-1112", "71-1110", "proof"],
      ["95-9015 through 95-9019", "No. 95-9019", "proof"],
      ["Nos. 88-1698 thru 88-1700", "88-1698 to 88-1700", "proof"],
      ["Nos. 541 to 545", "Nos. 541 to 545", "proof"],
      // As an item of a list, also its last.
      ["Nos. 93-1846, 97-1083 to 97-1085", "97-1083", "proof"],
      ["Nos. 74-1007 to 74-1009 and 74-1675", "74-1675", "proof"],
      ["Nos. 12 and 14 to 16", "No. 16", "proof"],
      ["Nos. 12 and 14 to 16, 18", "No. 12", "open"],
      ["Nos. 597 to 599, Dockets 72-1946 to 72-1948", "72-1948", "proof"],
      // Calendar numbers never prove.
      ["Nos. 597 to 599, Dockets 72-1946 to 72-1948", "598", "open"],
      ["Nos. 12 to 14", "Nos. 12 to 16", "open"],
      ["Civ. Nos. 12 to 14", "Crim. No. 13", "differ"],
      // No range: it falls, or its ends differ in more than the last group.
      ["Nos. 120 to 13", "No. 120", "open"],
      ["Nos. 12 to 12", "No. 12", "open"],
      ["Nos. 10-7 to 10-11", "No. 10-7", "open"],
      ["Nos. 71-1110 to 72-1112", "71-1110", "open"],
      ["Nos. 71-1110 to 1112", "71-1110", "open"],
      ["Nos. A-12 to B-14", "No. A-12", "open"],
      ["Nos. 12 to 14 to 16", "No. 12", "open"],
      ["No. 12 to 14", "No. 12", "open"],
    ]);
    await assertProperty(
      "a range proves by the two numbers it prints, and tells nothing apart",
      fc.property(
        fc.integer({ max: 99, min: 10 }),
        // Shorter numbers may be a range with their year: "10-11".
        fc.integer({ max: 99_000, min: 100 }),
        fc.integer({ max: 400, min: 2 }),
        fc.integer({ max: 500, min: 1 }),
        fc.constantFrom("to", "through", "thru"),
        (year, first, span, step, word) => {
          const last = first + span;
          const numbered = (number: number) => `No. ${year}-${number}`;
          const range = `Nos. ${year}-${first} ${word} ${year}-${last}`;
          expectRelation(range, numbered(first), "proof");
          expectRelation(range, numbered(last), "proof");
          const other = first + step;
          expectRelation(
            range,
            numbered(other),
            other === last ? "proof" : "open",
          );
          const falling = `Nos. ${year}-${last} ${word} ${year}-${first}`;
          expectRelation(falling, numbered(last), "open");
        },
      ),
    );
  });

  test("the code of an appeal may be left out, and no other code", async () => {
    expectRelations([
      ["12-0468", "No. DA 12-0468", "proof"],
      ["DA 06-0052", "06-0052", "proof"],
      ["DA 06-0052.", "No. 06-52", "proof"],
      ["DA 06-0052", "DA 06-0053", "differ"],
      ["DA 06-0052", "07-0052", "differ"],
      // Another code, another width, a date, or anything beside the number.
      ["OP 09-0609", "09-0609", "open"],
      ["DA 06-0052", "OP 06-0052", "open"],
      ["DA 06-52", "06-52", "open"],
      ["DA 10-2020", "10-2020", "open"],
      ["DA 06-0052-A", "06-0052", "open"],
      ["DA 06-0052, DA 06-0053", "06-0052", "open"],
      ["Nos. DA 06-0052", "06-0052", "open"],
    ]);
    const docket = fc
      .tuple(
        fc.integer({ max: 99, min: 10 }),
        // From 1700 on it may be the year of a date: "DA 10-2020".
        fc.integer({ max: 1699, min: 1 }),
      )
      .map(([year, number]) => `${year}-${`${number}`.padStart(4, "0")}`);
    await assertProperty(
      "the code of an appeal may be left out, and no other code",
      fc.property(
        docket,
        docket,
        fc.constantFrom("", "No. "),
        fc.constantFrom("OP", "PR", "AF"),
        (one, other, label, code) => {
          const appeal = `${label}DA ${one}`;
          expectRelation(appeal, one, "proof");
          expectRelation(appeal, `No. ${one}`, "proof");
          expectRelation(appeal, other, one === other ? "proof" : "differ");
          expectRelation(`${label}${code} ${one}`, one, "open");
        },
      ),
    );
  });

  test("one number in two terms is no proof", () => {
    expectRelations([
      ["No. 45, September Term, 1997", "No. 45", "proof"],
      ["No. 45, September Term, 1997", "No. 45 1997", "open"],
      ["No. 12, Spring Term 1997", "No. 12, Fall Term 1997", "open"],
      ["No. 12, Spring Term 1997", "No. 12, Spring Term, 1997", "proof"],
      ["September Term 1997, No. 45", "No. 45, Sept. Term 1997.", "proof"],
      ["No. 45, September Term, 1997", "No. 45, September Term, 1998", "open"],
      ["No. 45, October Term, 1997", "No. 45, March Term, 1997", "open"],
      [
        "No. 45, September Term, 1997",
        "No. 46, September Term, 1997",
        "differ",
      ],
    ]);
  });

  test("one number in two printed terms is never proof", async () => {
    const period = fc.constantFrom(
      "",
      "Spring ",
      "Summer ",
      "Fall ",
      "Winter ",
      "January ",
      "October ",
    );
    const term = fc.tuple(period, fc.constantFrom(1997, 1998));
    const place = fc.constantFrom<(docket: string, term: string) => string>(
      (docket, printed) => `${docket}, ${printed}`,
      (docket, printed) => `${printed}, ${docket}`,
    );
    await assertProperty(
      "one number in two printed terms is never proof",
      fc.property(
        fc.integer({ max: 99_999, min: 1 }),
        term,
        term,
        place,
        place,
        (number, one, other, placeOne, placeOther) => {
          const print = (
            [name, year]: readonly [string, number],
            join: (docket: string, term: string) => string,
          ) => join(`No. ${number}`, `${name}Term ${year}`);
          const isOneTerm = one[0] === other[0] && one[1] === other[1];
          expectRelation(
            print(one, placeOne),
            print(other, placeOther),
            isOneTerm ? "proof" : "open",
          );
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a heading that many cases share proves none of them", async () => {
    const word = fc.constantFrom("COVID", "Order", "List", "Rule", "Term");
    // What a hyphen may join to a word or a month: "COVID-19", "10-2020".
    const short = fc.oneof(
      fc.integer({ max: 99, min: 0 }).map(String),
      fc.integer({ max: 2099, min: 1700 }).map(String),
    );
    const hyphenated = fc
      .tuple(fc.oneof(word, short), short)
      .map((both) => both.join("-"));
    await assertProperty(
      "a heading that many cases share proves none of them",
      fc.property(
        fc.array(word, { maxLength: 2 }),
        hyphenated,
        fc.array(word, { maxLength: 2 }),
        fc.constantFrom(" ", ", "),
        (before, number, after, separator) => {
          const text = [...before, number, ...after].join(separator);
          expectRelation(text, text, "open");
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("two printed centuries are two years, and a short year is either, in any place", async () => {
    const year = fc.integer({ max: 99, min: 0 });
    await assertProperty(
      "two printed centuries are two years, and a short year is either, in any place",
      fc.property(
        year,
        fc.constantFrom("17", "18", "19", "20"),
        fc.constantFrom("", "17", "18", "19", "20"),
        fc.constantFrom("", "1-", "12-"),
        fc.constantFrom("-", "-CV-"),
        fc.integer({ max: 99_999, min: 1 }),
        (short, one, other, office, series, number) => {
          const print = (century: string) =>
            `No. ${office}${century}${`${short}`.padStart(2, "0")}${series}${number}`;
          const same = one === other ? "proof" : "differ";
          expectRelation(
            print(one),
            print(other),
            other === "" ? "open" : same,
          );
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("two dockets that print a number merge on a proof alone", async () => {
    const docket = fc.oneof(
      outside.map((text) => ({ read: null, text })),
      inside.map((read) => ({ read, text: read.text })),
    );
    await assertProperty(
      "two dockets that print a number merge on a proof alone",
      fc.property(docket, docket, (left, right) => {
        // One string may prove a docket, also where one copy labels it.
        fc.pre(unlabelled(left.text) !== unlabelled(right.text));
        const isProof =
          left.read !== null &&
          right.read !== null &&
          expectedOf(left.read, right.read) === "proof";
        expectForbidden(left.text, right.text, !isProof);
      }),
      { numRuns: 2000 },
    );
  });

  test("civil and criminal are the only words with several spellings", async () => {
    const civil = ["civ", "civil", "cv"];
    const criminal = ["crim", "criminal", "cr"];
    const word = fc.constantFrom(
      ...[...civil, ...criminal],
      ...["c", "ca", "civi", "cvl", "cra", "crm", "app", "application"],
      ...["a", "b", "d", "n", "s", "coa", "sc", "sct", "mag", "circuit"],
    );
    type Place = {
      readonly listed: ReadonlySet<string>;
      readonly print: (series: string, n: number) => string;
    };
    const place = fc.constantFrom<Place>(
      { listed: INNER_CODES, print: (series, n) => `No. 96-${series}-${n}` },
      { listed: OPENING_CODES, print: (series, n) => `No. ${series}-${n}` },
      { listed: CLOSING_CODES, print: (series, n) => `No. 96-${n}-${series}` },
    );
    const sayOf = (
      one: string,
      other: string,
      listed: ReadonlySet<string>,
    ): Relation => {
      const isListed = (text: string) =>
        civil.includes(text) || criminal.includes(text) || listed.has(text);
      if (!isListed(one) || !isListed(other)) {
        return "open";
      }
      const isOneSeries = [civil, criminal, [one]].some(
        (spellings) => spellings.includes(one) && spellings.includes(other),
      );
      return isOneSeries ? "proof" : "differ";
    };
    await assertProperty(
      "civil and criminal are the only words with several spellings",
      fc.property(
        place,
        word,
        word,
        fc.boolean(),
        fc.integer({ max: 99_999, min: 1 }),
        ({ listed, print }, one, other, isUpper, number) => {
          expectRelation(
            print(one, number),
            print(isUpper ? other.toUpperCase() : other, number),
            sayOf(one, other, listed),
          );
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a year after the decision is no term", async () => {
    const term = fc.constantFrom<(year: number, n: number) => string>(
      (year, n) => `No. ${n}, ${year}`,
      (year, n) => `No. ${n} ${year}`,
      (year, n) => `No. ${n}, Fall Term, ${year}`,
      (year, n) => `October Term ${year}, No. ${n}`,
    );
    await assertProperty(
      "a year after the decision is no term",
      fc.property(
        term,
        fc.integer({ max: 2030, min: 1850 }),
        fc.integer({ max: 2099, min: 1700 }),
        fc.integer({ max: 99_999, min: 1 }),
        (print, decisionYear, year, number) => {
          const text = print(year, number);
          const [one, other] = [
            twinDocketOf(text, decisionYear),
            twinDocketOf(`No. ${number}`, decisionYear),
          ];
          const isTerm = year <= decisionYear + 1;
          expect([
            text,
            decisionYear,
            one?.reading !== null,
            docketsProveOne(one, other),
            docketsForbidMerge(one, other),
            docketsDiffer(one, other),
          ]).toEqual([text, decisionYear, isTerm, isTerm, !isTerm, false]);
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a number is a year only up to the year after its decision", async () => {
    const isProof = (text: string, decisionYear: number | null) => {
      const docket = twinDocketOf(text, decisionYear);
      return docketsProveOne(docket, docket);
    };
    await assertProperty(
      "a number is a year only up to the year after its decision",
      fc.property(
        fc.integer({ max: 2030, min: 1850 }),
        fc.integer({ max: 2200, min: 1600 }),
        fc.constantFrom("", ", 12"),
        (decisionYear, number, after) => {
          const text = `93-${number}${after}`;
          expect([text, decisionYear, isProof(text, decisionYear)]).toEqual([
            text,
            decisionYear,
            number < 1700 || number > decisionYear + 1,
          ]);
        },
      ),
      { numRuns: 1000 },
    );
    for (const [text, decisionYear, expected] of [
      ["93-2034", 1993, true],
      ["93-2034", null, false],
      ["Order List, 10-2020", 2020, false],
      ["Order List, 01-2021", 2020, false],
      ["COVID-19 Orders", 2020, false],
      ["COVID-2020", 2020, false],
    ] as const) {
      expect([text, isProof(text, decisionYear)]).toEqual([text, expected]);
    }
  });

  test("what stands beside a docket number forbids a merge where the copies print it unlike", async () => {
    const number = fc.integer({ max: 99_999, min: 1 });
    // A calendar and a docket may trade places, a panel hide a division.
    const item = fc.oneof(
      fc
        .tuple(fc.constantFrom("Docket", "Calendar", "Part", "Room"), number)
        .map((both) => both.join(" ")),
      fc
        .tuple(fc.constantFrom("Div.", "Panel"), fc.constantFrom("A", "B"))
        .map((both) => both.join(" ")),
      fc.constantFrom("Spring Term, 1997", "Fall Term, 1997", "Civil"),
    );
    const items = fc.array(item, { maxLength: 4 });
    const separator = fc.constantFrom(", ", " ");
    await assertProperty(
      "what stands beside a docket number forbids a merge where the copies print it unlike",
      fc.property(
        // Outside the grammar what may be a year tells no case.
        number.filter((first) => first < 1700 || first > 2099),
        fc.oneof(
          fc.tuple(items, items),
          // One docket with its items in another order.
          items.map((all): [string[], string[]] => [all, all.toReversed()]),
        ),
        separator,
        (first, [one, other], joint) => {
          const print = (all: readonly string[]) =>
            // The second number keeps the string out of the grammar.
            [`Docket ${first}`, "Index No. 7", ...all].join(joint);
          const [left, right] = [print(one), print(other)];
          // All that is listed here is another docket, and "Civil" of none.
          const isRead = one.every((each) => each.startsWith("Docket"));
          expectForbidden(left, right, left !== right || !isRead);
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a digit group has one reading, and proof, difference and refusal agree with it", async () => {
    const group = fc.oneof(
      fc.constantFrom("6", "06", "006", "0006", "1906", "2006", "02006"),
      fc.constantFrom("96", "096", "0096", "00096", "1896", "1996", "1796"),
    );
    const decisionYear = fc.constantFrom(null, 1850, 1905, 1950, 2005, 2020);
    const place = fc.constantFrom<{
      /** Whether the group opens a longer number, so a year there is its year. */
      readonly isOpening: boolean;
      readonly print: (group: string, n: number) => string;
    }>(
      { isOpening: false, print: (printed) => `No. ${printed}` },
      { isOpening: true, print: (printed, n) => `No. ${printed}-${n}` },
      { isOpening: true, print: (printed, n) => `No. ${printed}-CV-${n}` },
      { isOpening: false, print: (printed, n) => `No. 1-${printed}-${n}` },
      { isOpening: false, print: (printed, n) => `No. ${n}-${printed}` },
      {
        isOpening: false,
        print: (printed, n) => `No. ${n}-A${printed}, Fall Term, 1840`,
      },
    );
    const sayOf = (
      one: string,
      other: string,
      decided: number | null,
    ): Relation => {
      const yearOf = (text: string) => {
        if (text.length === 2) {
          return "short";
        }
        return /^[12]/u.test(text) &&
          Number.parseInt(text, 10) <= (decided ?? 2098) + 1
          ? "long"
          : "none";
      };
      if (Number.parseInt(one, 10) === Number.parseInt(other, 10)) {
        return "proof";
      }
      const years = [yearOf(one), yearOf(other)].toSorted().join(" ");
      return years === "long short" && one.slice(-2) === other.slice(-2)
        ? "open"
        : "differ";
    };
    await assertProperty(
      "a digit group has one reading, and proof, difference and refusal agree with it",
      fc.property(
        place,
        group,
        group,
        decisionYear,
        // Not "No. 1-6-1700", a date.
        fc.integer({ max: 99_999, min: 2100 }),
        ({ isOpening, print }, one, other, decided, number) => {
          const [left, right] = [print(one, number), print(other, number)];
          const [from, to] = [
            twinDocketOf(left, decided),
            twinDocketOf(right, decided),
          ];
          const say = sayOf(one, other, decided);
          // A short year is of the hundred years up to the one after the decision.
          const isRecent =
            decided !== null &&
            Math.max(Number.parseInt(one, 10), Number.parseInt(other, 10)) >
              decided + 1 - 100;
          const said = say === "open" && isOpening && isRecent ? "proof" : say;
          const expected = {
            differs: said === "differ",
            forbids: said !== "proof",
            proves: said === "proof",
          };
          for (const [a, b] of [
            [from, to],
            [to, from],
          ] as const) {
            expect([
              left,
              right,
              decided,
              {
                differs: docketsDiffer(a, b),
                forbids: docketsForbidMerge(a, b),
                proves: docketsProveOne(a, b),
              },
            ]).toEqual([left, right, decided, expected]);
          }
        },
      ),
      { numRuns: 2000 },
    );
  });

  test("letters tell two dockets apart only in one place of the number", async () => {
    // Codes that are listed for every place.
    const letters = fc.constantFrom("", "", "CV", "CR", "CA");
    const places = fc.tuple(letters, letters, letters);
    const print = (
      [before, within, after]: readonly [string, string, string],
      n: number,
    ) =>
      `No. ${before && `${before}-`}96-${within && `${within}-`}${n}${after && `-${after}`}`;
    await assertProperty(
      "letters tell two dockets apart only in one place of the number",
      fc.property(
        places,
        places,
        fc.integer({ max: 99_999, min: 100 }),
        (one, other, number) => {
          const isConflict = one.some((text, at) => {
            const there = other[at] ?? "";
            return text !== "" && there !== "" && text !== there;
          });
          const [left, right] = [print(one, number), print(other, number)];
          expect([
            left,
            right,
            docketsDiffer(twinDocketOf(left), twinDocketOf(right)),
          ]).toEqual([left, right, isConflict]);
          expectForbidden(left, right, left !== right);
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("printed dockets forbid a merge unless they prove one", () => {
    for (const [left, right, expected] of [
      // Every word and number is there twice, and they are two dockets.
      ["Calendar 12, Docket 101", "Docket 12, Calendar 101", true],
      ["No. 123, Div. A", "No. 123, Div. B, Panel A", true],
      ["No. 96 Calendar 123", "No. 1996 Calendar 123", true],
      ["No. 160, Docket 30630", "No. 160, Docket 30631", true],
      ["No. 160, Docket 30630", "No. 30630, Docket 30631", true],
      ["No. 160, Docket 30630", "No. 30630, Docket 160", true],
      ["1:96-cv-01234", "2:96-cv-01234", true],
      // The division of one is the year of the other.
      ["1:01-cv-00062", "2:01-cv-00062", true],
      ["1:02-cv-00012", "2:01-cv-00012", true],
      ["Civil 1839", "Civil 1840", true],
      ["1840", "No. 1839", true],
      ["53,232", "53,232\u00BD", true],
      ["Nos. 12,345", "No. 12345", true],
      ["1997", "No. 45", true],
      // Two centuries, and numbers that end like a year.
      ["1906-1207 (CR)", "2006-1207 (CR)", true],
      ["96-21", "96-1821", true],
      ["96-21-1 (CR)", "96-1821-1 (CR)", true],
      ["No. 21, Docket 30630", "No. 1821, Docket 30630", true],
      ["No. 45 (97)", "No. 45 (1997)", true],
      // Other letters beside one number.
      ["CR 96-123", "CA 96-123", true],
      ["No. 21360A", "Nos. 21360B, 21361", true],
      ["Civil No. 96-123", "Criminal No. 96-123", true],
      ["No. 45 Spring Term 1997", "No. 45 Fall Term 1997", true],
      ["No. 45 (CR), Spring Term, 1997", "No. 45 (CR), Fall Term, 1997", true],
      ["96-1 CA, CR 97-2", "CA 97-2", true],
      // One copy prints less: a century, a series, a suffix, a judge. They may
      // be one docket, and nothing shows it.
      ["2006-1207", "06-1207", true],
      ["2006-435 & 2006-436", "06-435, 06-436", true],
      ["No. 1996 C 5612", "96 C 5612", true],
      ["CR 96-123", "No. 96-123", true],
      ["C.A. 96-123", "CA 96-123", true],
      ["No. 96-123 (GK)", "96-123", true],
      ["CV-96-123", "96-123-ABC", true],
      // One text, but no number that tells a case.
      ["1997", "1997", true],
      ["96-1821", "96-1821", true],
      ["September Term 1997", "September Term 1997", true],
      ["Docket 1700, Calendar 7", "Docket 1700, Calendar 7", true],
      ["53,232\u00BD", "53,232\u00BD", true],
      ["\u00BD", "\u00BD", true],
      ["No. 45, Sept. Term 1997", "No. 45 September Term, 1997", false],
      ["No. 18,935", "18935", false],
      // One number more could stand in for the one that tells them apart.
      ["No. 160, Docket 30630", "No. 160", true],
      ["No. 45 (CR), September Term 1997", "CR 45", true],
      ["Nos. 45,580 and 45,581", "No. 45580", true],
      ["No. 12, Docket 101", "No. 12, Docket 102, Calendar 101", true],
      [
        "No. 45, Spring Term, 1997",
        "No. 45, Fall Term, 1997, Docket 333",
        true,
      ],
      ["No. 123, Div. A", "No. 123, Div. B, Docket 456", true],
      // A proof has read both strings whole.
      ["Nos. 12, 13", "No. 13", false],
      ["Nos. 12 and 13", "No. 13", false],
      ["42470, 42331", "Nos. 42470, 42331", false],
      ["42470, 42331", "Nos. 42331, 42470", true],
      ["Nos. 12 and 12", "Nos. 12 and 13", true],
      ["No. 45, September Term 1997", "No. 45", false],
      ["No. 160, Docket 30630", "NO. 160,  Docket 30630", false],
      ["No. 160, Docket 30630", "Docket 30630", false],
      // Zeros are padding; the printed width tells a year from a number.
      ["No. 0096-1", "No. 96-1", false],
      ["No. 0096-1", "No. 1996-1", true],
      ["No. 06", "No. 1906", true],
      ["No. 98-19", "1998-0019", true],
      ["1:96-cv-00123", "1:96-cv-123", true],
      // Words without a number are a docket too, and they prove none.
      ["Div. A", "Div. B, No. 123", true],
      ["September Term", "No. 45", true],
      ["No. 45", "None", true],
      ["Adm. A", "Adm. B", true],
      ["Adm. A", "Adm. A", true],
    ] as const) {
      expectForbidden(left, right, expected);
    }
  });

  test("a copy that prints no letter and no digit says nothing", async () => {
    const marks = fc
      .array(
        fc.constantFrom("-", "\u2014", ".", ",", "/", "#", "(", ")", " "),
        {
          maxLength: 6,
        },
      )
      .map((all) => all.join(""));
    const printed = fc.oneof(
      outside,
      inside.map(({ text }) => text),
      fc.constantFrom("None", "Div. A", "\u00BD"),
    );
    await assertProperty(
      "a copy that prints no letter and no digit says nothing",
      fc.property(marks, printed, (blank, text) => {
        expect([blank, twinDocketOf(blank)]).toEqual([blank, null]);
        expectForbidden(blank, text, false);
        expect(isCandidate(blank, text)).toBe(true);
      }),
      { numRuns: 500 },
    );
    expect(docketsForbidMerge(null, twinDocketOf("No. 45"))).toBe(false);
  });

  test("any docket text in both copies forbids a merge without a proof", async () => {
    const word = fc.constantFrom(
      "Div. A",
      "Div. B",
      "Panel A",
      "None",
      "Misc.",
    );
    const words = fc.array(word, { maxLength: 3, minLength: 1 });
    const numbered = fc.integer({ max: 99_999, min: 1 }).map((n) => `No. ${n}`);
    await assertProperty(
      "any docket text in both copies forbids a merge without a proof",
      fc.property(
        words,
        words,
        fc.option(numbered),
        fc.constantFrom(", ", " "),
        (one, other, number, joint) => {
          // One copy prints words alone, so no number in it tells a case.
          const right = [...other, ...(number === null ? [] : [number])];
          expectForbidden(one.join(joint), right.join(joint), true);
        },
      ),
      { numRuns: 500 },
    );
  });

  test("a string that begins with a label is never read in another form", async () => {
    const singular = fc.constantFrom(
      ...["No", "No.", "NO", "Number", "Docket", "Dkt.", "Case", "Appeal"],
      ...["Docket No", "Docket No.", "Case No.", "DocketNo."],
    );
    const plural = fc.constantFrom(
      ...["Nos", "Nos.", "Numbers", "Dockets", "Docket Nos.", "Cases"],
    );
    const joint = fc.constantFrom("", " ", "-");
    const item = fc
      .tuple(fc.constantFrom("", "96-", "CV-", "96-CV-"), fc.nat(99_999))
      .map(([before, n]) => `${before}${n + 100}`)
      // "No. 100, 1700" is one number and its term.
      .filter((text) => !/^(?:1[789]|20)[0-9]{2}$/u.test(text));
    const items = fc.array(item, { maxLength: 3, minLength: 1 });
    const separator = fc.constantFrom(", ", "; ", " and ", " & ", ", and ");
    const coresOf = (text: string) => twinDocketOf(text)?.reading?.cores.length;
    await assertProperty(
      "a string that begins with a label is never read in another form",
      fc.property(
        fc.oneof(
          singular.map((label) => ({ isList: false, label })),
          plural.map((label) => ({ isList: true, label })),
        ),
        joint,
        item,
        items,
        separator,
        ({ isList, label }, join, drawn, others, between) => {
          // A label ends at a digit or a mark: "NoCV-100" is a word of its own.
          const isAttached = join === "" && !label.endsWith(".");
          const first = isAttached ? drawn.replace(/^CV-/u, "") : drawn;
          const labelled = `${label}${join}${first}`;
          const text = [labelled, ...others].join(between);
          for (const other of others) {
            // A list under a plural label alone names each of its numbers.
            if (!isList || coresOf(text) === undefined) {
              expect([text, coresOf(text)]).toEqual([text, undefined]);
              expectRelation(text, other, "open");
            }
            // Nor does a list without a label hold a labelled number.
            const list = `${other} and ${labelled}`;
            expect([list, coresOf(list)]).toEqual([list, undefined]);
          }
          // Alone, the label is read or the string is not.
          const bare = `No. ${first}`;
          expect(["open", "proof"]).toContain(relationOf(labelled, bare));
        },
      ),
      { numRuns: 1000 },
    );
    expectRelations([
      ["No123, Calendar-456", "Calendar-456", "open"],
      ["No123 and CV-456", "CV-456", "open"],
      ["CV-456, No123", "CV-456", "open"],
      ["Docket123, CV-456", "CV-456", "open"],
      ["Calendar-456, 96-123", "No. Calendar-456", "open"],
      ["No123", "No. 123", "proof"],
      ["No.123", "No. 123", "proof"],
      ["Nos.12, 13", "No. 13", "proof"],
      // A word after the digits labels nothing.
      ["83-346-Appeal", "No. 83-346-Appeal", "proof"],
    ]);
  });

  test("a string with a second reading of its scopes says nothing", () => {
    const terms = Array.from({ length: 51 }, (_, at) => `No. 12, ${1900 + at}`);
    expectRelations([
      ["No. 12; September Term 1997, 13", "No. 13, 1998", "open"],
      ["No. 12 Civil Nos. A-13, 14", "No. 12-Civil-A-13", "open"],
      ["No. 12 Civil Nos. A-13, 14", "No. 12", "open"],
      ["No. 45,580\u00B9", "No. 45,580-1", "open"],
      ["No. 53,232\u00BD", "No. 53,232-1-2", "open"],
      ["No. 160, Docket 30630", "No. 30630, Docket 30631", "open"],
      ["Nos. 12,345-12,450", "No. 12,365", "open"],
      ["1, No. 2, Civil, No. 3", "1, No. 2, CR, No. 3", "open"],
      ["No. 12, September Term 1997, No. 13", "No. 13, 1998", "open"],
      ["No. 13 (CR), Civil, No. 11", "Civil No. 13", "open"],
      ["Misc. Nos. A-13, 14", "No. A-13", "open"],
      // "no" inside a word is no label.
      ["NOV-12", "No. V-12", "open"],
      [terms.join("; "), "No. 12, 1950", "open"],
    ]);
  });

  test("dockets are candidates by a whole number both print, never by a part of one", () => {
    for (const [left, right, expected] of [
      ["Nos. 12 and 13", "No. 13", true],
      ["No. 12 (CR)", "CR 12", true],
      ["1:96-cv-01234", "96-1234", true],
      ["45,580", "No. 45,580", true],
      ["Nos. 541 to 545", "No. 545", true],
      ["No. 012P06", "No. 12P06.", true],
      ["No. 72, Docket 79-2060", "79-2060", true],
      ["Nos. 95-1788 and 96-1410", "1995-1788", true],
      // What may be a date still has its number, so it does not meet every docket.
      ["1-02-2039", "No. 1-02-2039", true],
      ["1-02-2039", "1-02-1982", false],
      ["1-02-2039", "1-02-3076", false],
      ["2013-2026", "2013-1821", false],
      // Nothing between the ends, no part of a number, and no year.
      ["Nos. 541 to 545", "No. 543", false],
      ["No. 123 (CR)", "No. 1234", false],
      ["CR 96-12", "CR 96-13", false],
      ["No. 12 (CR), 1997", "No. 13 (CR), 1997", false],
      // A copy that prints no number may be of any docket.
      ["September Term 1997", "No. 12", true],
      ["1997", "No. 12", true],
      ["None", "No. 12", true],
      // Dockets that share a number and differ are no candidates.
      ["Nos. 12, 13", "Nos. 12, 14", false],
    ] as const) {
      expect([left, right, isCandidate(left, right)]).toEqual([
        left,
        right,
        expected,
      ]);
      expect(isCandidate(right, left)).toBe(expected);
    }
    expect(twinDocketOf(null)).toBeNull();
    expect(twinDocketOf("  ")).toBeNull();
    expect(areDocketCandidates(null, twinDocketOf("No. 12"))).toBe(true);
  });

  test("zeros, case, dashes and a century never change which numbers are compared", async () => {
    // Numbers of any shape: "12P06", "1-88-1727", "2006-CF-0012-B".
    const part = fc.oneof(
      fc.integer({ max: 99, min: 1 }).map(String),
      fc.integer({ max: 2100, min: 1 }).map(String),
      // Listed for every place.
      fc.constantFrom("a", "s", "cv", "crim"),
    );
    const zeros = fc.array(fc.nat({ max: 2 }), { maxLength: 5, minLength: 5 });
    await assertProperty(
      "zeros, case, dashes and a century never change which numbers are compared",
      fc.property(
        fc.array(part, { maxLength: 5, minLength: 1 }),
        zeros,
        zeros,
        fc.constantFrom("-", "\u2013"),
        fc.constantFrom("", " (CR)"),
        (printed, one, other, dash, mark) => {
          fc.pre(printed.some((each) => /[0-9]/u.test(each)));
          // Three groups around a day or a month may be a date.
          fc.pre(
            !/^(?:[a-z]+-)*[0-9]+-(?:[12]?[0-9]|3[01])-[0-9]+(?:-[a-z]+)*$/u.test(
              printed.join("-"),
            ),
          );
          const print = (padding: readonly number[], joint: string) =>
            `No. ${printed
              .map((each, at) =>
                /[0-9]/u.test(each)
                  ? `${"0".repeat(padding[at] ?? 0)}${each}`
                  : each,
              )
              .join(joint)}`;
          const left = print(one, "-");
          const right = print(other, dash).toUpperCase();
          expectRelation(left, right, "proof");
          // Outside the grammar the same numbers are read.
          for (const longer of [right, `${left}${mark}`, `${right}${mark}`]) {
            expect([left, longer, isCandidate(left, longer)]).toEqual([
              left,
              longer,
              true,
            ]);
          }
          const [first = "", ...rest] = printed;
          // "1900-A" has no number beside its year, so 1900 is the number.
          if (
            /^(?:19|20)[0-9]{2}$/u.test(first) &&
            rest.some((each) => /[0-9]/u.test(each))
          ) {
            // A year is printed with four digits, so without padding.
            const long = print([0, ...one.slice(1)], "-");
            const short = `No. ${[first.slice(2), ...rest].join("-")}`;
            expect([long, short, isCandidate(long, short)]).toEqual([
              long,
              short,
              true,
            ]);
          }
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a string with digits joined by a hyphen never lacks a number", async () => {
    const run = fc.oneof(
      fc.integer({ max: 31, min: 1 }).map(String),
      fc.integer({ max: 12, min: 1 }).map((each) => `0${each}`.slice(-2)),
      fc.integer({ max: 2099, min: 1700 }).map(String),
    );
    await assertProperty(
      "a string with digits joined by a hyphen never lacks a number",
      fc.property(
        fc.array(run, { maxLength: 4, minLength: 2 }),
        fc.constantFrom("", "No. ", "Term 1997, ", "Decided "),
        fc.constantFrom("", " (CR)", ", 1997"),
        (runs, before, after) => {
          const text = `${before}${runs.join("-")}${after}`;
          expect([text, twinDocketOf(text)?.numbers.size ?? 0]).not.toEqual([
            text,
            0,
          ]);
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a docket is a candidate of every string that prints it whole", async () => {
    await assertProperty(
      "a docket is a candidate of every string that prints it whole",
      fc.property(
        fc.constantFrom(...Object.values(OUTSIDE)),
        inside,
        (wrap, { text }) => {
          const docket = text.replace(/\.$/u, "");
          const longer = wrap(docket);
          fc.pre(longer.includes(docket));
          expect([longer, docket, isCandidate(longer, docket)]).toEqual([
            longer,
            docket,
            true,
          ]);
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a proven docket is a candidate that does not differ, and equal keys meet the same others", async () => {
    const docket = fc.oneof(
      inside.map(({ text }) => text),
      outside,
      fc.constantFrom("No. 123, 2034", "93-2034", "No. 2034", "2034, 12345"),
    );
    const dockets = fc.oneof(
      fc.tuple(docket, docket, docket),
      // One string, which two decision years may read in two ways.
      fc
        .tuple(docket, docket)
        .map(([one, other]): [string, string, string] => [one, one, other]),
    );
    const decisionYear = fc.constantFrom(null, 1800, 1895, 1993, 2033);
    const years = fc.tuple(decisionYear, decisionYear, decisionYear);
    await assertProperty(
      "a proven docket is a candidate that does not differ, and equal keys meet the same others",
      fc.property(dockets, years, ([left, right, third], decided) => {
        const [one, two, other] = [
          twinDocketOf(left, decided[0]),
          twinDocketOf(right, decided[1]),
          twinDocketOf(third, decided[2]),
        ];
        expect(docketsDiffer(one, one)).toBe(false);
        if (docketsProveOne(one, two)) {
          expect([left, right, docketsDiffer(one, two)]).toEqual([
            left,
            right,
            false,
          ]);
          expect([left, right, areDocketCandidates(one, two)]).toEqual([
            left,
            right,
            true,
          ]);
        }
        if (one?.key === two?.key) {
          expect(areDocketCandidates(one, two)).toBe(true);
          expect(areDocketCandidates(one, other)).toBe(
            areDocketCandidates(two, other),
          );
        }
      }),
      { numRuns: 1000 },
    );
  });

  test("the time for each character has a bound, whatever the string repeats", async () => {
    const repeated = [
      ...["x", "a", "1", "0", "-", " ", ",", ".", "/", "(", ":", "\u00BD"],
      ...["-a", "a ", "1,", ",000", "no ", "nos. ", "and ", "-1", "1/", "db "],
      ...["disciplinary docket ", "October Term 1997, ", "1a", "12-cv-"],
    ];
    const starts = ["", "No. ", "No. 123-", "Nos. 12, 13 "];
    const start = fc.constantFrom(...starts);
    const piece = fc.constantFrom(...repeated);
    await assertProperty(
      "the time for each character has a bound, whatever the string repeats",
      fc.property(
        start,
        fc.array(piece, { maxLength: 4, minLength: 1 }),
        (before, pieces) => {
          const part = pieces.join("");
          const text = `${before}${part.repeat(Math.ceil(8000 / part.length))}`;
          // The test's own time limit is the bound: one pass takes about a
          // millisecond, a look back from each character far more.
          expect(docketsDiffer(twinDocketOf(text), twinDocketOf(text))).toBe(
            false,
          );
        },
      ),
      {
        // Each piece alone after each start, then what is drawn.
        examples: starts.flatMap((before) =>
          repeated.map((each): [string, string[]] => [before, [each]]),
        ),
        numRuns: 300,
      },
    );
  });

  // One reading leaves hundreds of megabytes of tokens behind, which the next
  // reading, and the files after this one, would otherwise pile theirs on.
  const readLarge = (text: string) => {
    const docket = twinDocketOf(text);
    Bun.gc(true);
    return docket;
  };

  // Read again for each part, 200,000 of them would take far longer.
  for (const [shape, print] of Object.entries({
    "a fraction after each number": (size) =>
      `No. ${"12\u00BD, ".repeat(size)}`,
    "a list": (size) =>
      Array.from({ length: size }, (_, at) => `96-${at}`).join(", "),
    "completions after a slash": (size) =>
      `Nos. ${"1".repeat(size)}${"/2".repeat(size)}`,
    dashes: (size) => `No. 12${"-".repeat(size)}13`,
    "hyphenated parts": (size) => `No. 1${"-1".repeat(size)}`,
    labels: (size) => "no. ".repeat(size),
    letters: (size) => `No. ${"a".repeat(size)}`,
    "letters after a number": (size) => `No. 123-${"x".repeat(size)}`,
    "letters apart": (size) => `No. 1 ${"a ".repeat(size)}`,
    "numbers and slashes": (size) => `No. ${"1/".repeat(size)}`,
    "one long number": (size) => `No. ${"1".repeat(size)}`,
    "open parentheses": (size) => `No. 12 ${"(".repeat(size)}`,
    spaces: (size) => `No. 12${" ".repeat(size)}13`,
    terms: (size) => "September Term 1997, ".repeat(size),
    "thousands groups": (size) => `No. 1${",234".repeat(size)}`,
    "wide ranges": (size) =>
      `Nos. ${Array.from(
        { length: size },
        (_, at) => `${100_000 + at}-${200_000 + at}`,
      ).join(", ")}`,
  } as const satisfies Record<string, (size: number) => string>)) {
    test(`200,000 parts are read and compared: ${shape}`, () => {
      const [one, other] = [
        readLarge(print(200_000)),
        readLarge(print(199_999)),
      ];
      expect(docketsDiffer(one, other)).toBe(docketsDiffer(other, one));
      expect(docketsProveOne(one, other)).toBe(docketsProveOne(other, one));
      expect(areDocketCandidates(one, other)).toBe(
        areDocketCandidates(other, one),
      );
      expect(docketsForbidMerge(one, other)).toBe(
        docketsForbidMerge(other, one),
      );
    });
  }
});
