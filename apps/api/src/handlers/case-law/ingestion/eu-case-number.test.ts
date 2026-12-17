import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  celexToCaseNumber,
  readCaseLawCelex,
  readEuDocket,
} from "./eu-case-number";

const docket = (value: string) => ({ type: "docket" as const, docket: value });
const refused = <TReason extends string>(reason: TReason) => ({
  type: "refused" as const,
  reason,
});

test("every document form maps to its court's register", () => {
  for (const [celex, read] of [
    ["62024CJ0436", "C-436/24"],
    ["62023TJ0201", "T-201/23"],
    ["62023CC0100", "C-100/23"],
    ["62024CO0050", "C-50/24"],
    ["62024TO0012", "T-12/24"],
    ["62009FJ0100", "F-100/09"],
    ["62013FO0060", "F-60/13"],
    // An act numbered beside the first, and a corrigendum.
    ["62014FO0049(01)", "F-49/14"],
    ["62019CJ0311R(01)", "C-311/19"],
    ["62018CO0577(01)R(01)", "C-577/18"],
    // Third-party proceedings, seizure orders, opinions on agreements.
    ["62019TT0012", "T-12/19"],
    ["62020CS0003", "C-3/20"],
    ["62019CV0001", "C-1/19"],
    ["62015CX0002", "C-2/15"],
    ["61954CJ0001", "C-1/54"],
    ["62024CJ0007", "C-7/24"],
  ] as const) {
    expect(celexToCaseNumber(celex)).toEqual(docket(read));
  }
});

test("a CELEX number that names no case is refused by its reason, never answered as text", () => {
  for (const celex of [
    "",
    "invalid",
    "32024R0001",
    "62013FO00601",
    "62013FO060",
    "62013fo0060",
    "62013XO0060",
    "62013CJ0060R",
    "62013CJ0060(01)R",
    "62013CJ0060R(01)(01)",
    "62013CJ0060 ",
    "62013CJ0060_SUM",
  ]) {
    expect({ celex, read: celexToCaseNumber(celex) }).toEqual({
      celex,
      read: refused("malformed"),
    });
  }
  for (const celex of [
    // No year, a year before the Court, a case number no case has.
    "60000CT0000",
    "60000CJ0001",
    "61952CJ0001",
    "62021CJ0000",
    "62099CJ0001",
    // Courts not yet open, or already closed.
    "61988TJ0001",
    "62004FJ0001",
    "62017FJ0001",
  ]) {
    expect({ celex, read: celexToCaseNumber(celex) }).toEqual({
      celex,
      read: refused("impossible"),
    });
  }
});

test("a corrigendum says so beside the act it corrects, and only an unnumbered act is the first", () => {
  for (const [celex, corrigendum, isFirstAct] of [
    ["62019CJ0311", false, true],
    ["62019CJ0311(01)", false, false],
    ["62019CJ0311R(01)", true, false],
    ["62019CJ0311(01)R(01)", true, false],
  ] as const) {
    expect(readCaseLawCelex(celex)).toEqual({
      type: "read",
      court: "C",
      document: "J",
      corrigendum,
      isFirstAct,
      docket: "C-311/19",
    });
  }
});

test("a docket reads the same in any case, padding or dash, and one without its letter only where the year names the court", () => {
  for (const [text, read] of [
    ["c-0042/21", "C-42/21"],
    ["C-0042/21 P-DEP", "C-42/21 P-DEP"],
    ["t‑0814/17", "T-814/17"],
    ["C – 42/21", "C-42/21"],
    ["C-42/2021", "C-42/21"],
    ["C-42/2021 P-DEP", "C-42/21 P-DEP"],
    ["0214/85", "C-214/85"],
    ["214/85", "C-214/85"],
    ["1/54", "C-1/54"],
    ["214/1985", "C-214/85"],
    ["C-214/1985", "C-214/85"],
    ["360/88 - REV", "C-360/88 - REV"],
  ] as const) {
    expect({ text, read: readEuDocket(text) }).toEqual({
      text,
      read: docket(read),
    });
  }
  // From 1989 a docket without a letter may be another court's.
  for (const text of ["42/89", "42/21", "42/2021", "42/00", "42/52"]) {
    expect({ text, read: readEuDocket(text) }).toEqual({
      text,
      read: refused("court_unstated"),
    });
  }
  for (const text of ["", "C-42", "C-42/211", "X-42/21", "Case C-42/21"]) {
    expect({ text, read: readEuDocket(text) }).toEqual({
      text,
      read: refused("not_a_docket"),
    });
  }
  // A case number no case has, a year its court registered none in.
  for (const text of [
    "C-0/21",
    "C-0000/21",
    "0/85",
    "C-12345/21",
    "C-42/1952",
    "T-42/88",
    "F-42/04",
    "F-42/2017",
  ]) {
    expect({ text, read: readEuDocket(text) }).toEqual({
      text,
      read: refused("impossible"),
    });
  }
});

test("generated: docket, CELEX number and docket again are one fixed point, and both readers refuse the same cases", () => {
  // What the courts' registers hold, stated apart from the reader.
  const opened = { C: 1953, T: 1989, F: 2005 } as const;
  const closed = { C: 2052, T: 2052, F: 2016 } as const;
  let accepted = 0;
  assertProperty(
    "generated: docket, CELEX number and docket again are one fixed point, and both readers refuse the same cases",
    fc.property(
      fc.constantFrom("C" as const, "T" as const, "F" as const),
      // The hundred years two digits tell apart.
      fc.integer({ min: 1953, max: 2052 }),
      fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 9999 })),
      fc.record({
        letter: fc.constantFrom("upper", "lower", "none"),
        dash: fc.constantFrom("-", "‑", "–", " − "),
        zeros: fc.integer({ min: 0, max: 3 }),
        fullYear: fc.boolean(),
        // The form a docket is printed with; the CELEX number has none of it.
        form: fc.constantFrom(
          "",
          " P",
          " P-DEP",
          " P(R)",
          " P (I)",
          " P-REC",
          " P–REV",
          " P TO",
          " RX-II",
          "-DEP",
          " - REV",
        ),
      }),
      fc.constantFrom("", "(01)", "R(01)", "(01)R(02)"),
      (court, year, number, spelling, suffix) => {
        const registered =
          number > 0 && year >= opened[court] && year <= closed[court];
        const letterless = spelling.letter === "none" && court === "C";
        const letter =
          spelling.letter === "lower" ? court.toLowerCase() : court;
        const text = [
          letterless ? "" : `${letter}${spelling.dash}`,
          "0".repeat(spelling.zeros),
          String(number),
          "/",
          spelling.fullYear ? String(year) : String(year).slice(2),
          spelling.form,
        ].join("");
        const celex = `6${String(year)}${court}J${String(number).padStart(4, "0")}${suffix}`;
        const read = readEuDocket(text);
        if (letterless && year > 1988) {
          expect(read).toEqual(refused("court_unstated"));
          return;
        }
        if (!registered) {
          expect(read).toEqual(refused("impossible"));
          expect(celexToCaseNumber(celex)).toEqual(refused("impossible"));
          return;
        }
        accepted += 1;
        const own = `${court}-${String(number)}/${String(year).slice(2)}`;
        const printed = `${own}${spelling.form}`;
        expect(read).toEqual(docket(printed));
        expect(readEuDocket(printed)).toEqual(docket(printed));
        expect(celexToCaseNumber(celex)).toEqual(docket(own));
        expect(readEuDocket(own)).toEqual(docket(own));
      },
    ),
  );
  expect(accepted).toBeGreaterThan(0);
});

test("generated: a CELEX number and every label of its docket read as one docket", () => {
  assertProperty(
    "generated: a CELEX number and every label of its docket read as one docket",
    fc.property(
      fc.integer({ min: 1953, max: 2052 }),
      fc.integer({ min: 1, max: 9999 }),
      fc.constantFrom("J", "O", "C", "T"),
      fc.integer({ min: 0, max: 3 }),
      fc.boolean(),
      (year, number, document, zeros, lower) => {
        const yy = String(year).slice(2);
        const own = docket(`C-${String(number)}/${yy}`);
        expect(
          celexToCaseNumber(
            `6${String(year)}C${document}${String(number).padStart(4, "0")}`,
          ),
        ).toEqual(own);
        const padded = `${"0".repeat(zeros)}${String(number)}/${yy}`;
        expect(readEuDocket(`${lower ? "c" : "C"}-${padded}`)).toEqual(own);
        // Without the letter it is the same docket, or refused: never another.
        expect(readEuDocket(padded)).toEqual(
          Number(yy) >= 53 && Number(yy) <= 88
            ? own
            : refused("court_unstated"),
        );
      },
    ),
  );
});
