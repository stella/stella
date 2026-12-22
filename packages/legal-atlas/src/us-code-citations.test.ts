import { describe, expect, test } from "bun:test";

import {
  formatUsCodeReference,
  locateUsCodeCitations,
  normalizeUsCodeReference,
  parseUsCodeAnchor,
  parseUsCodeReference,
  parseUsCodeWorkIdentifier,
  readUsCodeCitations,
  usCodeAnchor,
  usCodeReference,
  usCodeWorkEli,
  usCodeWorkIdentifier,
} from "./us-code-citations";
import type { LocatedUsCodeCitation } from "./us-code-citations";
import { LISTED_PATHS_MAX, TEXT_LISTED_PATHS_MAX } from "./us-code-path-list";

/** `42 U.S.C. 1983(a)(1) et seq.`, then the printed span it was read from. */
const read = (text: string): readonly [string, string][] =>
  locateUsCodeCitations(text).map((citation) => [
    printedCitation(citation),
    text.slice(citation.start, citation.end),
  ]);

const printedCitation = (citation: LocatedUsCodeCitation): string =>
  `${usCodeWorkIdentifier(citation.work)}${citation.path
    .map((label) => `(${label})`)
    .join("")}${citation.openEnded ? " et seq." : ""}`;

type Case = readonly [text: string, expected: readonly [string, string][]];

const expectCases = (cases: readonly Case[]): void => {
  for (const [text, expected] of cases) {
    expect({ text, found: read(text) }).toEqual({ text, found: expected });
  }
};

/**
 * Free Law Project's own examples of the two codes: the `examples` of the
 * `U.S.C.` and `C.F.R.` entries of reporters-db's `laws.json`, and the U.S.C.
 * strings of eyecite's `test_FindTest.py`. See `us-code-citations.LICENSE`.
 */
// Annotated rather than `as const`: a deep literal table of this size is a
// union the type checker cannot represent.
const FREE_LAW_PROJECT_CASES: readonly Case[] = [
  ["1 U.S.C. § 1", [["1 U.S.C. 1", "1 U.S.C. § 1"]]],
  ["1 U.S.C.A. § 1", [["1 U.S.C. 1", "1 U.S.C.A. § 1"]]],
  ["1 U.S.C.S. § 1", [["1 U.S.C. 1", "1 U.S.C.S. § 1"]]],
  [
    "1 U.S.C.U. §§ 1-2",
    [
      ["1 U.S.C. 1", "1 U.S.C.U. §§ 1"],
      ["1 U.S.C. 2", "2"],
    ],
  ],
  ["1 U.S.C. sec. 1", [["1 U.S.C. 1", "1 U.S.C. sec. 1"]]],
  [
    "1 U.S.C. Sections 1-2",
    [
      ["1 U.S.C. 1", "1 U.S.C. Sections 1"],
      ["1 U.S.C. 2", "2"],
    ],
  ],
  [
    "1 USC S. 1-2",
    [
      ["1 U.S.C. 1", "1 USC S. 1"],
      ["1 U.S.C. 2", "2"],
    ],
  ],
  ["1 U.S. Code §1", [["1 U.S.C. 1", "1 U.S. Code §1"]]],
  [
    "21, United States Code, Section 853",
    [["21 U.S.C. 853", "21, United States Code, Section 853"]],
  ],
  [
    "18, United States Code, Section 3500",
    [["18 U.S.C. 3500", "18, United States Code, Section 3500"]],
  ],
  [
    // The `(l)` is the source's: a scanned `(1)`.
    "18, United States Code, Section 981(a)(l)(C)",
    [
      [
        "18 U.S.C. 981(a)(1)(C)",
        "18, United States Code, Section 981(a)(l)(C)",
      ],
    ],
  ],
  ["48 C.F.R. § 38.48", [["48 C.F.R. 38.48", "48 C.F.R. § 38.48"]]],
  ["18 U. S. C. § 4241", [["18 U.S.C. 4241", "18 U. S. C. § 4241"]]],
  [
    "18 U. S. C. §§4241-4243",
    [
      ["18 U.S.C. 4241", "18 U. S. C. §§4241"],
      ["18 U.S.C. 4243", "4243"],
    ],
  ],
  [
    "42 U.S.C. § 405(r)(2) (2019)",
    [["42 U.S.C. 405(r)(2)", "42 U.S.C. § 405(r)(2)"]],
  ],
];

/** How opinions, statutes and regulations print the two codes. */
const FORMS: readonly Case[] = [
  [
    "We have jurisdiction under 28 U.S.C. § 1291, and we reverse.",
    [["28 U.S.C. 1291", "28 U.S.C. § 1291"]],
  ],
  [
    "42 U.S.C. § 1983(a)(1)(A)",
    [["42 U.S.C. 1983(a)(1)(A)", "42 U.S.C. § 1983(a)(1)(A)"]],
  ],
  ["42 USC 1983", [["42 U.S.C. 1983", "42 USC 1983"]]],
  ["42 U.S.C. §1983", [["42 U.S.C. 1983", "42 U.S.C. §1983"]]],
  ["Title 42 U.S.C. § 1983", [["42 U.S.C. 1983", "Title 42 U.S.C. § 1983"]]],
  [
    "42 U.S.C.A. § 1983 (West 2012)",
    [["42 U.S.C. 1983", "42 U.S.C.A. § 1983"]],
  ],
  ["28 U.S.C. Sec.1782", [["28 U.S.C. 1782", "28 U.S.C. Sec.1782"]]],
  ["29 U.S.C.\n216(b)", [["29 U.S.C. 216(b)", "29 U.S.C.\n216(b)"]]],
  ["26 U.S.C. § 501(c)(3)", [["26 U.S.C. 501(c)(3)", "26 U.S.C. § 501(c)(3)"]]],
  [
    "the Act of 1967,29 U.S.C. § 621 et seq.",
    [["29 U.S.C. 621 et seq.", "29 U.S.C. § 621 et seq."]],
  ],
  [
    "21 U.S.C. [§§] 951 et seq.",
    [["21 U.S.C. 951 et seq.", "21 U.S.C. [§§] 951 et seq."]],
  ],
  [
    "Title 18, United States Code, Section § 3742(a)",
    [["18 U.S.C. 3742(a)", "Title 18, United States Code, Section § 3742(a)"]],
  ],
  [
    "in violation of Title 18,\n      United States Code, Section 1546(a).",
    [
      [
        "18 U.S.C. 1546(a)",
        "Title 18,\n      United States Code, Section 1546(a)",
      ],
    ],
  ],
  [
    "section 1983 of title 42, United States Code",
    [["42 U.S.C. 1983", "section 1983 of title 42, United States Code"]],
  ],
  [
    "Section 586 of 28 United States Code describes the duties",
    [["28 U.S.C. 586", "Section 586 of 28 United States Code"]],
  ],
  [
    "section\n          994(a)(1) of title 28, United States Code",
    [
      [
        "28 U.S.C. 994(a)(1)",
        "section\n          994(a)(1) of title 28, United States Code",
      ],
    ],
  ],
  // The Code numbers inserted sections with a hyphen, often typeset as an
  // en dash, and the dash before a number as long as the first opens a range.
  [
    "42 U. S. C. § 2000e–2(a)(1)",
    [["42 U.S.C. 2000e-2(a)(1)", "42 U. S. C. § 2000e–2(a)(1)"]],
  ],
  [
    "42 U.S.C. § 2000e-5(e)(1)",
    [["42 U.S.C. 2000e-5(e)(1)", "42 U.S.C. § 2000e-5(e)(1)"]],
  ],
  [
    "42 U.S.C. §§ 2000e–2000e-17",
    [
      ["42 U.S.C. 2000e", "42 U.S.C. §§ 2000e"],
      ["42 U.S.C. 2000e-17", "2000e-17"],
    ],
  ],
  ["15 U.S.C. § 78aaa", [["15 U.S.C. 78aaa", "15 U.S.C. § 78aaa"]]],
  ["42 U.S.C. § 300gg-11", [["42 U.S.C. 300gg-11", "42 U.S.C. § 300gg-11"]]],
  ["18 U.S.C. §§ 2261A(l)", [["18 U.S.C. 2261a(l)", "18 U.S.C. §§ 2261A(l)"]]],
  // Lists and ranges.
  [
    "42 U.S.C. §§ 1981, 1982, and 1983",
    [
      ["42 U.S.C. 1981", "42 U.S.C. §§ 1981"],
      ["42 U.S.C. 1982", "1982"],
      ["42 U.S.C. 1983", "1983"],
    ],
  ],
  [
    "15 U.S.C. §§ 78j(b), 78t(a)",
    [
      ["15 U.S.C. 78j(b)", "15 U.S.C. §§ 78j(b)"],
      ["15 U.S.C. 78t(a)", "78t(a)"],
    ],
  ],
  [
    // Without a sign, a number stands before a listed number it is joined
    // to, but a list it does not announce is open: see `a key the print
    // could continue`.
    "12 U.S.C. 2601, 2603-2605, 2607, 3353, 5511; 15 U.S.C. 1601 et seq.",
    [
      ["12 U.S.C. 2601", "12 U.S.C. 2601"],
      ["15 U.S.C. 1601 et seq.", "15 U.S.C. 1601 et seq."],
    ],
  ],
  [
    "12 U.S.C. §§ 2601, 2603-2605, 2607, 3353, 5511; 15 U.S.C. 1601 et seq.",
    [
      ["12 U.S.C. 2601", "12 U.S.C. §§ 2601"],
      ["12 U.S.C. 2603", "2603"],
      ["12 U.S.C. 2605", "2605"],
      ["12 U.S.C. 2607", "2607"],
      ["12 U.S.C. 3353", "3353"],
      ["12 U.S.C. 5511", "5511"],
      ["15 U.S.C. 1601 et seq.", "15 U.S.C. 1601 et seq."],
    ],
  ],
  [
    "42 U.S.C. § 1983, 28 U.S.C. § 1331",
    [
      ["42 U.S.C. 1983", "42 U.S.C. § 1983"],
      ["28 U.S.C. 1331", "28 U.S.C. § 1331"],
    ],
  ],
  [
    "28 U.S.C. § 1291, 1 F.3d 2 (9th Cir. 1993)",
    [["28 U.S.C. 1291", "28 U.S.C. § 1291"]],
  ],
  [
    "18 U.S.C. §§ 2701, et seq",
    [["18 U.S.C. 2701 et seq.", "18 U.S.C. §§ 2701, et seq"]],
  ],
  // Coordinated paragraphs continue at the level whose label is alike.
  [
    "42 U.S.C. § 2000e-2(a)(1) and (2)",
    [
      ["42 U.S.C. 2000e-2(a)(1)", "42 U.S.C. § 2000e-2(a)(1)"],
      ["42 U.S.C. 2000e-2(a)(2)", "(2)"],
    ],
  ],
  [
    "29 U.S.C. § 203(s)(1)(A), (B)",
    [
      ["29 U.S.C. 203(s)(1)(A)", "29 U.S.C. § 203(s)(1)(A)"],
      ["29 U.S.C. 203(s)(1)(B)", "(B)"],
    ],
  ],
  [
    "42 U.S.C. § 1983(a)(2) and (d)",
    [
      ["42 U.S.C. 1983(a)(2)", "42 U.S.C. § 1983(a)(2)"],
      ["42 U.S.C. 1983(d)", "(d)"],
    ],
  ],
  // Star pagination an opinion's text carries inside a citation.
  [
    "28 U.S.C. *5§ 1782 permitting them",
    [["28 U.S.C. 1782", "28 U.S.C. *5§ 1782"]],
  ],
  // The Code of Federal Regulations.
  [
    "12 C.F.R. § 1026.18(c)(1)(i)",
    [["12 C.F.R. 1026.18(c)(1)(i)", "12 C.F.R. § 1026.18(c)(1)(i)"]],
  ],
  ["12 CFR 1026.18", [["12 C.F.R. 1026.18", "12 CFR 1026.18"]]],
  [
    "in accordance with 49\n      CFR § 40.285, an individual",
    [["49 C.F.R. 40.285", "49\n      CFR § 40.285"]],
  ],
  [
    "40 CFR 60.18(i)(4)(vii)",
    [["40 C.F.R. 60.18(i)(4)(vii)", "40 CFR 60.18(i)(4)(vii)"]],
  ],
  [
    "29 C.F.R. §§ 1910.1200, 1910.1201",
    [
      ["29 C.F.R. 1910.1200", "29 C.F.R. §§ 1910.1200"],
      ["29 C.F.R. 1910.1201", "1910.1201"],
    ],
  ],
  [
    "29 C.F.R. § § 1614.106(b)",
    [["29 C.F.R. 1614.106(b)", "29 C.F.R. § § 1614.106(b)"]],
  ],
  [
    "12 C.F.R. §§ 1026.18–1026.20",
    [
      ["12 C.F.R. 1026.18", "12 C.F.R. §§ 1026.18"],
      ["12 C.F.R. 1026.20", "1026.20"],
    ],
  ],
  [
    "Code of Federal Regulations, 40 C.F.R. § 52.21(b)(23)",
    [["40 C.F.R. 52.21(b)(23)", "40 C.F.R. § 52.21(b)(23)"]],
  ],
  // The publisher includes the labels before the dash in the section.
  [
    "26 C.F.R. § 1.401(k)-1(a)(1)",
    [["26 C.F.R. 1.401(k)-1(a)(1)", "26 C.F.R. § 1.401(k)-1(a)(1)"]],
  ],
  [
    "Treas. Reg. § 1.401(k)-1(a)(4)(iii)",
    [
      [
        "26 C.F.R. 1.401(k)-1(a)(4)(iii)",
        "Treas. Reg. § 1.401(k)-1(a)(4)(iii)",
      ],
    ],
  ],
  [
    "Treas. Reg. § 1.367(d)-1T(c)(1)",
    [["26 C.F.R. 1.367(d)-1T(c)(1)", "Treas. Reg. § 1.367(d)-1T(c)(1)"]],
  ],
  [
    "Treas. Reg. § 301.6231(a)(6)-1(a)(2)",
    [
      [
        "26 C.F.R. 301.6231(a)(6)-1(a)(2)",
        "Treas. Reg. § 301.6231(a)(6)-1(a)(2)",
      ],
    ],
  ],
  [
    "26 C.F.R. (Treas. Reg.) § 1.170A-14(g)(6).",
    [
      [
        "26 C.F.R. 1.170A-14(g)(6)",
        "26 C.F.R. (Treas. Reg.) § 1.170A-14(g)(6)",
      ],
    ],
  ],
  [
    "See Treas. Reg.\n\n        § 1.41-3A. Promulgated",
    [["26 C.F.R. 1.41-3A", "Treas. Reg.\n\n        § 1.41-3A"]],
  ],
  [
    "Treas. Reg. § 1.482‑1(a)(1)",
    [["26 C.F.R. 1.482-1(a)(1)", "Treas. Reg. § 1.482‑1(a)(1)"]],
  ],
  // The Federal Acquisition Regulation is title 48.
  ["FAR 52.212-5(b)", [["48 C.F.R. 52.212-5(b)", "FAR 52.212-5(b)"]]],
  ["48 C.F.R. § 52.212-5", [["48 C.F.R. 52.212-5", "48 C.F.R. § 52.212-5"]]],
  // A one-digit section with letters is continued by a one-digit tail.
  ["16 U.S.C. § 1a-2(h)", [["16 U.S.C. 1a-2(h)", "16 U.S.C. § 1a-2(h)"]]],
  [
    "16 U.S.C. §§ 1-4",
    [
      ["16 U.S.C. 1", "16 U.S.C. §§ 1"],
      ["16 U.S.C. 4", "4"],
    ],
  ],
  // A citation of several sections keeps its last one before prose.
  [
    "28 U.S.C. §§ 1331 and 1343 confer jurisdiction",
    [
      ["28 U.S.C. 1331", "28 U.S.C. §§ 1331"],
      ["28 U.S.C. 1343", "1343"],
    ],
  ],
  [
    "28 U.S.C. Sections 1331 and 1343 confer jurisdiction",
    [
      ["28 U.S.C. 1331", "28 U.S.C. Sections 1331"],
      ["28 U.S.C. 1343", "1343"],
    ],
  ],
  ["42 U.S.C. §§ 1983 and 12 days", [["42 U.S.C. 1983", "42 U.S.C. §§ 1983"]]],
  // A range of paragraphs ends inside the same section.
  [
    "8 U.S.C. § 1229a(c)(6)–(7)",
    [
      ["8 U.S.C. 1229a(c)(6)", "8 U.S.C. § 1229a(c)(6)"],
      ["8 U.S.C. 1229a(c)(7)", "(7)"],
    ],
  ],
  [
    "12 C.F.R. § 1026.18(c)(1)-(3)",
    [
      ["12 C.F.R. 1026.18(c)(1)", "12 C.F.R. § 1026.18(c)(1)"],
      ["12 C.F.R. 1026.18(c)(3)", "(3)"],
    ],
  ],
  // The Department of Justice's regulations open with part 0.
  ["28 C.F.R. § 0.85(a)", [["28 C.F.R. 0.85(a)", "28 C.F.R. § 0.85(a)"]]],
];

/** Text that is not a citation of a section of either code. */
const NOT_SECTIONS = [
  // The United States Reports, Statutes at Large, public laws, the Register.
  "Brown v. Board of Education, 347 U.S. 483 (1954)",
  "42 U.S. 1983",
  "124 Stat. 119",
  "Pub. L. No. 111-148",
  "78 Fed. Reg. 67,929",
  "1986 U.S.C.C.A.N. 3555, 3555",
  // A section with no title, which only an earlier citation could supply.
  "a § 1983 claim",
  "§§ 1983 and 1985",
  // A code named as a whole, a title, a part, a chapter, an appendix.
  "the United States Code",
  "Titles 18 and 26, United States Code",
  "15 U.S.C.",
  "12 C.F.R. pt. 1026",
  "12 C.F.R. Part 1026, Subpart C",
  "42 CFR\npt. 483 (long-term care facilities)",
  "25 C.F.R. part 2",
  "42 U.S.C. ch. 21",
  "50 U.S.C. app. § 5",
  // A CFR number without its section's point is a part, never a section.
  "12 CFR 1026",
  "3 CFR 446 (1969)",
  // Titles past the code's range.
  "99 U.S.C. § 1",
  "55 U.S.C. § 1",
  "51 C.F.R. § 1.1",
  // Names that only look like the codes.
  "L.A. County/U.S.C. Medical Center",
  "Crimv.U.S.C.I.R.",
  "U.S.C. Industries, Inc.",
  "USCIS contends",
  "the CFR Court",
  "University of Southern California (USC)",
  "as far as 52.212-5 goes",
  // Another code entirely.
  "Kan. Stat. Ann. § 21-3516(a)(2)",
  "Mass. Gen. Laws ch. 1, § 2",
  "Fla. Stat. § 120.68 (2007)",
] as const;

describe("locateUsCodeCitations", () => {
  test("reads every Free Law Project example of the two codes", () => {
    expectCases(FREE_LAW_PROJECT_CASES);
  });

  test("reads the forms opinions, statutes and regulations print", () => {
    expectCases(FORMS);
  });

  test("reads nothing that is not a section of either code", () => {
    for (const text of NOT_SECTIONS) {
      expect({ text, found: read(text) }).toEqual({ text, found: [] });
    }
  });

  test("a citation in running text keeps its place among the words", () => {
    const text =
      "Plaintiffs sued under 42 U.S.C. § 1983 and invoked 12 C.F.R. § 1026.18(c); the court applied 28 U.S.C. § 1331.";
    const found = locateUsCodeCitations(text);
    expect(found.map(({ start, end }) => text.slice(start, end))).toEqual([
      "42 U.S.C. § 1983",
      "12 C.F.R. § 1026.18(c)",
      "28 U.S.C. § 1331",
    ]);
    expect(found.map(({ start }) => start)).toEqual(
      found.map(({ start }) => start).toSorted((left, right) => left - right),
    );
  });
});

describe("readUsCodeCitations", () => {
  test("counts the ranges it reads and the citations that name no section", () => {
    const counts = [
      "42 U.S.C. § 1983 and 28 U.S.C. §§ 1331, 1343",
      "42 U.S.C. §§ 1981-1983",
      "42 U.S.C. §§ 1981-83, 1985-86",
      "8 U.S.C. § 1229a(c)(6)-(7)",
      "12 C.F.R. pt. 1026",
      "50 U.S.C. app. § 501",
      "15 U.S.C. § 168111",
      "the U.S.C. and its titles",
      "section 1915A of title 28, United States Code, governs",
    ].map((text) => {
      const { citations, ranges, refused } = readUsCodeCitations(text);
      return [text, citations.length, ranges, refused];
    });
    expect(counts).toEqual([
      ["42 U.S.C. § 1983 and 28 U.S.C. §§ 1331, 1343", 3, 0, 0],
      ["42 U.S.C. §§ 1981-1983", 2, 1, 0],
      ["42 U.S.C. §§ 1981-83, 1985-86", 4, 2, 0],
      ["8 U.S.C. § 1229a(c)(6)-(7)", 2, 1, 0],
      ["12 C.F.R. pt. 1026", 0, 0, 1],
      ["50 U.S.C. app. § 501", 0, 0, 1],
      ["15 U.S.C. § 168111", 0, 0, 1],
      ["the U.S.C. and its titles", 0, 0, 0],
      ["section 1915A of title 28, United States Code, governs", 1, 0, 0],
    ]);
  });
});

/** The sections with their paths, and what was left out: refused, unproven, undecided. */
const keysOf = (text: string) => {
  const { citations, refused, unproven, undecided } = readUsCodeCitations(text);
  return [
    citations
      .map(
        ({ work, path }) =>
          `${work.section}${path.map((label) => `(${label})`).join("")}`,
      )
      .join(" "),
    refused,
    unproven,
    undecided,
  ];
};

describe("a key the print could continue", () => {
  test("is kept only as the whole continued form the list has, else counted", () => {
    for (const [text, sections, unproven] of [
      // A dash of any kind, spaced or not, before digits or a scanned letter.
      ["26 C.F.R. § 1.1502—20 provides", "", 1],
      ["26 C.F.R. § 1.401(k)—1 provides", "1.401(k)-1", 0],
      ["20 C.F.R. § 404.1525 - 2 provides", "", 2],
      ["29 C.F.R. § 2520.102 - 30X3)", "", 2],
      ["42 U.S.C. § 2000d–l", "", 1],
      ["42 U.S.C. § 2000d - l", "", 1],
      ["42 U.S.C. § 2000d-ll", "", 1],
      ["26 C.F.R. § 1.401(k)-l", "", 1],
      ["42 U.S.C. § 2000e ― 2(a)", "2000e-2(a)", 0],
      // A number without a sign that a connector, a word or an amount goes on from.
      ["18 U.S.C. 120 to 150 kilograms", "", 2],
      ["18 U.S.C. 120 through 150 months", "", 2],
      ["18 U.S.C. 500 or more", "", 1],
      ["42 U.S.C. 2018.", "2018", 0],
      // List items: an amount ends them, the list decides a bare number.
      ["18 U.S.C. §§ 241, 250,000.", "241", 1],
      ["18 U.S.C. §§ 241, 500 €", "241", 1],
      ["18 U.S.C. §§ 241, 500 kilograms", "241", 1],
      ["42 U.S.C. §§ 1983, 2018.", "1983 2018", 0],
      // `et seq.` ends what the plural announced.
      ["29 U.S.C. §§ 1001 et seq., and 1132(a), 15.", "1001 1132(a)", 1],
      // A neighbour's tail, with a path too.
      ["42 U.S.C. §§ 2000e-2, 3(a)", "2000e-2", 1],
      ["42 U.S.C. §§ 2000e-2, § 3(a)", "2000e-2 3(a)", 0],
      // A shortened end is a range where the list has both ends and not the
      // dashed form; where it has the dashed form, that section is read.
      ["42 U.S.C. § 1981-83", "1981 1983", 0],
      ["29 U.S.C. § 1101-14.", "1101 1114", 0],
      ["43 U.S.C. 270-3.", "270-3", 0],
      ["42 U.S.C. § 247d-7e.", "247d-7e", 0],
      ["16 U.S.C. § 470-1(5).", "470-1(5)", 0],
      ["43 U.S.C. § 270-1 to 270-3 (repealed 1971)", "270-1 270-3", 0],
      ["43 U.S.C. § 270-1-99.", "", 1],
      ["43 U.S.C. § 270-1 - 99.", "", 2],
      // Without a sign, a number before a connector stands where the list
      // has it and the number after the connector.
      ["28 U.S.C. 2201 and 2202.", "2201", 1],
      ["42 USC 1983, 1985 and 1986 as well", "1983", 2],
      ["(29 U.S.C. 216; 217) with", "216", 1],
      ["28 U.S.C. 636 and the Local Rules", "", 1],
      ["18 U.S.C. 2 and 3 years", "", 2],
    ] as const) {
      expect([text, ...keysOf(text)]).toEqual([text, sections, 0, unproven, 0]);
    }
  });
});

describe("sections announced", () => {
  test("a number after one section is a section only where the print shows it", () => {
    for (const [text, sections, unproven] of [
      // Another citation, a year, a docket number, a heading.
      ["42 U.S.C. § 1983, 100 Stat. 1234", "1983", 1],
      ["42 U.S.C. § 1983, 2020 WL 12345", "1983", 1],
      ["42 U.S.C. § 1983, 9th Cir. 2020", "1983", 1],
      ["42 U.S.C. § 1983, 12-3456", "1983", 1],
      ["42 U.S.C. § 1983; 1. Background", "1983", 1],
      ["42 U.S.C. § 1983, and 2) the claim", "1983", 1],
      ["42 U.S.C. § 1983, 1985", "1983", 1],
      ["42 U.S.C. § 1983 and 1985", "1983", 1],
      ["42 U.S.C. §§ 78n(d) and 78n(e), 1970, as amended", "78n(d) 78n(e)", 1],
      ["42 U.S.C. §§ 1981, 1983; 2. Background", "1981 1983", 1],
      ["42 U.S.C. §§ 1, 3, 12-3456", "1 3", 1],
      // Part of a date, a docket number, an edition, a quantity, an act.
      ["42 U.S.C. §§ 1983, 1988, 10/12/2020", "1983 1988", 1],
      ["42 U.S.C. §§ 1983, 1988, 1:20-cv-01234", "1983 1988", 1],
      ["42 U.S.C. §§ 1983, 1988, 20-cv-1234", "1983 1988", 1],
      ["42 U.S.C. §§ 1983, 1988, 2020-1234", "1983 1988", 1],
      ["28 U.S.C. §§ 1, 2, 3d ed.", "1 2", 1],
      ["11 U.S.C. §§ 101, 362, 500 dollars", "101 362", 1],
      ["42 U.S.C. §§ 1983, 1988, 2020, as amended", "1983 1988", 1],
      ["42 U.S.C. §§ 1983, 1988, 1. Background", "1983 1988", 1],
      ["42 U.S.C. §§ 1983, 1988 and 12 claims", "1983 1988", 1],
      ["20 C.F.R. § 404.1520, 12.34 percent", "404.1520", 1],
      ["20 C.F.R. § 404.1520, 19.50 per hour", "404.1520", 1],
      // A sign or a path of its own, the number before it, or a plural.
      ["42 U.S.C. § 1983 and § 1985", "1983 1985", 0],
      ["42 U.S.C. § 1983, 1985(3)", "1983 1985(3)", 0],
      ["42 U.S.C. § 2000e, 2000e-5", "2000e 2000e-5", 0],
      ["42 U.S.C. §§ 1981, 1983 and 1985", "1981 1983 1985", 0],
      ["42 U.S.C. sections 1981 and 1983", "1981 1983", 0],
      ["18 U.S.C. §§ 371, 1956, 1957", "371 1956 1957", 0],
      ["18 U.S.C. §§ 924(a), 1963.", "924(a) 1963", 0],
      ["18 U.S.C. §§ 1111 and 2. The", "1111 2", 0],
      ["15 U.S.C. §§ 1, 2. The", "1 2", 0],
      ["15 U.S.C. §§ 77b, 77d and others", "77b 77d", 0],
      ["42 U.S.C. §§ 1396, 1396a-1396u (1992)", "1396 1396a 1396u", 0],
      ["28 C.F.R. §§ 16.22(b); 16.24. They", "16.22(b) 16.24", 0],
      ["40 C.F.R. §§ 122.21, 124.1-124.21.", "122.21 124.1 124.21", 0],
      ["20 C.F.R. § 404.1520, 404.1521", "404.1520 404.1521", 0],
      ["20 C.F.R. 404.1565 and 416.965).", "404.1565 416.965", 0],
      ["20 C.F.R. § 404.1565, 3.5 percent", "404.1565", 1],
      // A section of another act.
      ["42 U.S.C. § 1983 and § 5 of the Clayton Act", "1983", 1],
      // A range is printed as one number, or joined by any word where the
      // list has both ends.
      ["42 U.S.C. § 1981-1983", "1981 1983", 0],
      ["42 U.S.C. § 1981 to 1983", "1981 1983", 0],
      ["42 U.S.C. § 1981 - 1983.", "1981 1983", 0],
      ["42 U.S.C. § 2000e to 2000e-17", "2000e 2000e-17", 0],
      // The last digits of a higher number are a range's far end.
      ["42 U.S.C. §§ 1981-83", "1981 1983", 0],
      [
        "28 U.S.C. §§ 1331–32, 1441–46 and 1391(a)",
        "1331 1332 1441 1446 1391(a)",
        0,
      ],
      ["42 U.S.C. §§ 620-28, 670-79a", "620 628 670 679a", 0],
      ["42 U.S.C. §§ 1981-83(a)", "1981 1983(a)", 0],
      ["42 U.S.C. § 1983, §§ 1985-86", "1983 1985 1986", 0],
      ["49 U.S.C. §§ 80101-80116", "80101 80116", 0],
      ["28 U.S.C. § 2254(d)-2254(d)(8)", "2254(d) 2254(d)(8)", 0],
      // Letters, paths and dashed numbers at either end.
      ["28 U.S.C. §§ 1915-15a", "1915 1915a", 0],
      ["42 U.S.C. §§ 1396a-96u", "1396a 1396u", 0],
      ["42 U.S.C. §§ 1981(a)-83(b)", "1981(a) 1983(b)", 0],
      ["42 U.S.C. §§ 5714-21-25", "5714-21 5714-25", 0],
      ["42 U.S.C. §§ 300aa-10 to 34", "300aa-10 300aa-34", 0],
      // A sign inside a list speaks for what follows it.
      ["43 U.S.C. §§ 942-3, § 270-3", "942-3 270-3", 0],
      ["28 U.S.C. §§ 1331-32, § 2201-02", "1331 1332 2201 2202", 0],
      ["15 U.S.C. §§ 1 and 2, § 3 of the Clayton Act", "1 2", 1],
      ["28 U.S.C. § 1331, §§ 101-02 of the Clayton Act", "1331", 1],
      // An unclear end leaves the number before it open: neither is keyed.
      ["42 U.S.C. § 2000e — 99(f)(1)", "", 2],
      ["28 U.S.C. § 1331-2", "1331 1332", 0],
      ["28 U.S.C. §§ 1331-32-33", "", 1],
      ["28 U.S.C. §§ 1331—32—33", "", 1],
      ["6 U.S.C. §§ 242a-32-33", "", 1],
      ["1 U.S.C. 1−1", "", 1],
      // One printed number that is no section, and may be another's misprint.
      ["42 U.S.C. § 2000(e)-2", "", 1],
      ["42 U.S.C. § 2000-5(e)", "", 1],
      ["42 U.S.C. § 1320-7b(b)", "", 1],
      ["5 U.S.C. § 22-1", "", 1],
      ["18 U.S.C. § 45-6-204", "", 1],
      ["17 C.F.R. § 240.10b — 5(b)", "240.10b-5(b)", 0],
      // Set off by space on both sides, with no path after it.
      ["17 C.F.R. § 240.10b — 5.", "", 2],
      ["20 C.F.R. § 404.1525 - 2.", "", 2],
      ["20 C.F.R. § 404.1525 — 2.", "", 2],
      ["42 C.F.R. § 483.25 — 10.", "", 2],
      ["48 C.F.R. § 52.212—5.", "52.212-5", 0],
      ["Treas. Reg. § 1.117-\n\n        3(c).", "1.117-3(c)", 0],
      ["42 U.S.C. § 2000e-\n   5(f)", "2000e-5(f)", 0],
      ["12 C.F.R. § 1026.18—12 claims", "", 1],
      // A regulation's dash that may be a range, whatever the sign.
      ["20 C.F.R. 404.1545-46", "", 1],
      ["20 C.F.R. §§ 404.1545-46", "", 1],
      ["20 C.F.R. §§ 404.1545-6", "", 1],
      ["20 C.F.R. §§ 404.1545 through 46", "404.1545", 1],
      ["20 C.F.R. § 416.971-76", "", 1],
      ["46 C.F.R. §§ 67.07-11", "", 1],
      ["46 C.F.R. § 67.07-11", "", 1],
      ["45 C.F.R. §§ 9999.10-12", "", 1],
      ["49 C.F.R. §§ 178.340-343", "", 1],
      ["26 C.F.R. §§ 1.100-05", "", 1],
      ["48 C.F.R. §§ 15.301-308", "", 1],
      ["48 C.F.R. §§ 15.300-08", "", 1],
      ["17 C.F.R. §§ 230.501-508", "", 1],
      ["20 C.F.R. § 404.1520, 404.1571-76", "404.1520", 1],
      ["20 C.F.R. §§ 404.1520, 404.1571-76, 416.920", "404.1520", 2],
      ["48 C.F.R. §§ 31.205-41, 15.301-308", "31.205-41", 1],
      ["29 C.F.R. § 2520.102-30X3)", "", 1],
      // An unlisted parenthesis before the dash, another letter,
      // or digits after letters.
      ["20 C.F.R. §§ 404.1520(d)-22", "", 1],
      ["20 C.F.R. § 404.1520(d)-22", "", 1],
      ["49 C.F.R. §§ 178.340(a)-43", "", 1],
      ["49 C.F.R. § 178.340(a)(viii)-43", "", 1],
      ["26 C.F.R. §§ 1.401(k)-1", "1.401(k)-1", 0],
      ["17 C.F.R. §§ 240.10a-10b", "", 1],
      ["17 C.F.R. § 240.10a-10b", "", 1],
      ["49 C.F.R. §§ 178.340-340a", "", 1],
      ["49 C.F.R. § 178.340-340a", "", 1],
      ["17 C.F.R. § 240.15c2-11", "", 1],
      // A full number after the dash is the range's end.
      ["20 C.F.R. § 404.1520-404.1530", "404.1520 404.1530", 0],
      ["20 C.F.R. § 404.1520-42 U.S.C. § 405(g)", "404.1520", 0],
      // After one sign: the list has it.
      ["48 C.F.R. § 1404.804-70", "1404.804-70", 0],
      ["48 C.F.R. § 31.205-41", "31.205-41", 0],
      ["48 C.F.R. § 31.201-3", "31.201-3", 0],
      ["40 C.F.R. § 86.1811-04", "86.1811-04", 0],
      ["17 C.F.R. § 210.4-10(c)", "210.4-10(c)", 0],
      ["12 C.F.R. § 563.18-2(e)(3)", "", 1],
      ["20 C.F.R. § 404.1545-1540", "", 1],
      ["12 C.F.R. §§ 563.18-2", "", 1],
      ["Treas. Reg. § 1.1502-20", "", 1],
      // After several: the list has it and nothing where a range would end.
      ["17 C.F.R. §§ 240.10b-5", "240.10b-5", 0],
      ["48 C.F.R. §§ 31.205-41", "31.205-41", 0],
      ["48 C.F.R. §§ 31.201-3", "", 1],
      ["48 C.F.R. §§ 31.205-41, 52.216-7", "31.205-41 52.216-7", 0],
      ["12 C.F.R. § 1026.18 – 12 claims", "", 2],
      ["42 U.S.C. §§ 2000e-5-2000e-9", "2000e-5 2000e-9", 0],
      // What a dash goes on with leaves the number before it open.
      ["42 U.S.C. § 1983 – 2 years later", "", 2],
      ["42 U.S.C. §§ 1981, 1983 – 12 claims", "1981", 2],
      ["42 U.S.C. §§ 401-34.1", "", 1],
      ["28 U.S.C. §§ 1331-42 U.S.C. § 1983", "1331", 0],
      ["31 U.S.C. §§ 3829–3732 (False Claims Act)", "", 1],
      // A capital after a comma is a reporter's only with its page.
      ["28 U.S.C. §§ 1602-1611, Panama and others", "1602 1611", 0],
      ["28 U.S.C. §§ 1331, 1343, A court", "1331 1343", 0],
      ["28 U.S.C. §§ 1291, 1 F.3d 2", "1291", 0],
      ["42 U.S.C. § 1983-28 U.S.C. § 1343", "1983", 0],
      ["42 U.S.C. § 1983-85", "1983 1985", 0],
      ["28 U.S.C. § 2201-02", "2201 2202", 0],
      ["41 U.S.C. §§ 601-13", "", 1],
      ["15 U.S.C. §§ 1691-169U", "", 1],
      // Several announced and both ends listed.
      ["28 U.S.C. §§ 1331-2", "1331 1332", 0],
      ["28 U.S.C. §§ 2201-02", "2201 2202", 0],
      // Printed by the title: one section.
      ["43 U.S.C. § 270-3", "270-3", 0],
      ["48 U.S.C. §§ 1424-2", "1424-2", 0],
      ["20 U.S.C. §§ 1132-3, 1132-4", "1132-3 1132-4", 0],
      ["42 U.S.C. § 2000e-5(f)(1)", "2000e-5(f)(1)", 0],
      ["15 U.S.C. § 78u-4(b)", "78u-4(b)", 0],
      // The end of a range that starts with its dash or point is counted.
      ["26 C.F.R. §§ 1.61-1 to -3", "1.61-1", 1],
      ["42 U.S.C. §§ 1395w-21 to -28", "1395w-21", 1],
      ["38 C.F.R. §§ 3.100-.115", "3.100", 1],
      // A list goes on past `et seq.`, and past a number that is left out.
      ["29 U.S.C. §§ 1001 et seq., and 1132(a)", "1001 1132(a)", 0],
      ["29 U.S.C. §§ 1001 et seq., and 1132", "1001", 1],
      // A plain number after a dashed section may be its neighbour's tail;
      // `,111` may also group digits.
      ["42 U.S.C. §§ 300gg-91,111-12.", "", 1],
      ["42 U.S.C. §§ 2000e-2, 3.", "2000e-2", 1],
      // A dash and one letter: another code's section, or a scanned `1`.
      ["29 U.S.C. § 1001 et seq., and § 198-c of the Labor Law", "1001", 1],
      ["42 U.S.C. § 2000d-l (relating to race)", "", 1],
      ["17 C.F.R. § 240.13b2-l.", "", 1],
      ["29 U.S.C. § 1001 et seq.; 42 U.S.C. § 1983", "1001 1983", 0],
      ["18 U.S.C. § 1341, 1343 and 1344", "1341", 2],
      // What counts something ends the citation before it.
      ["18 U.S.C. §§ 241, 500 dollars", "241", 1],
      ["18 U.S.C. §§ 371, 250,000 dollars", "371", 1],
      ["18 U.S.C. §§ 241 and 120 calendar days", "241", 1],
      ["18 U.S.C. §§ 241 and 120 (one hundred twenty) months", "241", 1],
      ["18 U.S.C. §§ 2 and 111(a) to 120 months in prison", "2 111(a)", 1],
      ["18 U.S.C. §§ 1343-44 months", "", 1],
      ["18 U.S.C. § 924(c) to 60 consecutive months", "924(c)", 1],
      ["18 U.S.C. §§ 1343, 1344 to 46 months", "1343 1344", 1],
      ["21 U.S.C. §§ 841(a)(1), 846, and 120 months", "841(a)(1) 846", 1],
      ["18 U.S.C. §§ 251 to 262 inch", "251", 1],
      ["18 U.S.C. §§ 4201 to 4218 are", "4201", 1],
      // A number that reads on as a sentence is a section the title lists.
      ["42 U.S.C. §§ 1981 and 19833 for", "1981", 1],
      ["42 U.S.C. §§ 1981 and 1983 for", "1981 1983", 0],
      // What follows the first section never takes it away.
      ["42 U.S.C. §§ 1981 and 1983 claims", "1981 1983", 0],
      ["42 U.S.C. §§ 1981 and 1983 per the court", "1981 1983", 0],
      // A note's mark after the sentence's point is no part of the number.
      ["42 U.S.C. § 1983.2 The", "1983", 0],
      ["42 U.S.C. § 2000e-16.8 In", "2000e-16", 0],
      ["42 U.S.C. §§ 1981-1983.2 The", "1981 1983", 0],
      // A point and digits that may be something else leave the number open:
      // two digits, no new sentence, no section of the title, a regulation.
      ["42 U.S.C. § 1983.25 The", "", 1],
      ["42 U.S.C. § 1983.2 and", "", 1],
      ["42 U.S.C. 1983.2 and", "", 1],
      ["42 U.S.C. § 19833.2 The", "", 1],
      ["26 U.S.C. § 1.6 The", "", 1],
      ["26 U.S.C. § 61.1 The", "", 1],
      ["17 U.S.C. § 240.1 The", "", 1],
      ["17 U.S.C. § 240.10 The", "", 1],
      ["43 U.S.C. § 315a-12.5", "", 1],
      ["42 U.S.C. §§ 1981, 1983.25", "1981", 1],
      ["17 C.F.R. § 240.10b-5.1 The", "", 1],
      ["17 C.F.R. 240.10b-5.1 The", "", 1],
      ["17 C.F.R. § 240.10b-5.20 Underlying", "", 1],
      ["49 C.F.R. § 571.208.1 NHTSA", "", 1],
      // A connector or an em dash against the number; any other word.
      ["11 U.S.C. §§ 101through150", "101 150", 0],
      ["11 U.S.C. §§ 101and 362", "101 362", 0],
      ["28 U.S.C. § 1331—1332", "1331 1332", 0],
      ["28 U.S.C. §§ 1331—32", "1331 1332", 0],
      ["28 U.S.C. § 1331, 1343provides", "1331", 1],
      ["28 U.S.C. §§ 1331 to 1343provides", "1331", 1],
    ] as const) {
      expect([text, ...keysOf(text)]).toEqual([text, sections, 0, unproven, 0]);
    }
  });

  test("the first number after a code without a sign must stand as a section", () => {
    for (const [text, sections, unproven] of [
      ["28 U.S.C. 1331", "1331", 0],
      ["28 U.S.C. 1331 (2018)", "1331", 0],
      ["42 U.S.C. 2000e", "2000e", 0],
      ["42 U.S.C. 2018 ed.", "", 1],
      ["42 U.S.C. 2018 ed., § 1983", "", 1],
      ["42 U.S.C. 2018 Supp. III", "", 1],
      // A number before the sign is the page's, a misprint or the edition.
      ["28 U.S.C. 8 § 1331", "1331", 0],
      ["42 U.S.C. 1983 § 1988", "1988", 1],
      // A number that reads on as a longer one, a compound or a sentence.
      ["18 U.S.C. 250,000 dollars", "", 1],
      ["42 U.S.C. 1983.5 Million", "", 1],
      ["18 U.S.C. 10/12", "", 1],
      ["18 U.S.C. 500-dollar fine", "", 1],
      ["18 U.S.C. 10-year term", "", 1],
      ["18 U.S.C. 10%", "", 1],
      ["18 U.S.C. 500 \u20AC", "", 1],
      ["18 U.S.C. 500 dollars", "", 1],
      ["18 U.S.C. 5 kilograms", "", 1],
      ["18 U.S.C. 5 counts", "", 1],
      ["18 U.S.C. 120 months", "", 1],
      ["18 U.S.C. 120\nmonths", "", 1],
      ["18 U.S.C. 120 calendar days", "", 1],
      ["18 U.S.C. 120 (one hundred twenty) months", "", 1],
      ["18 U.S.C. 120 to 150 months", "", 2],
      ["42 U.S.C. 1983 claims", "", 1],
      ["12 C.F.R. 26.5 years", "", 1],
      ["42 U.S.C. 1983, which", "1983", 0],
      ["42 U.S.C. 1981 and 42 U.S.C. 1983.", "1981 1983", 0],
      // Past an amount, a sign speaks of a section the title lists.
      ["21 U.S.C. 10 years\n §§ 841(a)(1)", "841(a)(1)", 1],
      ["21 U.S.C. 1000 dollars § 841", "841", 1],
      ["21 U.S.C. 250,000 dollars § 841", "841", 1],
      ["21 U.S.C. 120 calendar days §§ 841, 846", "841 846", 1],
      ["21 U.S.C. 10 years § 99999", "", 2],
      ["29 C.F.R. 10 years § 1614.105", "", 2],
      ["18 U.S.C. 10 years\n\n§ 12", "", 1],
      ["under 28 U.S.C.\n24\n\n§ 1915A(a).", "1915a(a)", 0],
      ["28 U.S.C. 8 Section 1331", "", 1],
      ["28 U.S.C. 1331 F.3d", "", 1],
    ] as const) {
      expect([text, ...keysOf(text)]).toEqual([text, sections, 0, unproven, 0]);
    }
  });

  test("FAR names the regulation only with its own numbers", () => {
    for (const [text, sections, unproven] of [
      ["FAR 52.212-5", "52.212-5", 0],
      ["FAR § 31.204", "31.204", 0],
      ["FAR 31.204(c)", "31.204(c)", 0],
      ["The Federal Acquisition Regulation (FAR), FAR 31.204", "31.204", 0],
      ["HOW FAR 12.5 MILES", "", 1],
      ["HOW FAR 12.500 IS", "", 1],
      ["FAR 31.204 applies", "", 1],
      ["FAR § 91.103", "", 1],
      ["FAR 4.5(c)", "", 1],
    ] as const) {
      expect([text, ...keysOf(text)]).toEqual([text, sections, 0, unproven, 0]);
    }
  });
});

describe("listed paths", () => {
  const usc = "42 U.S.C. § 1983";
  const cfr = "20 C.F.R. § 404.1520";

  test("a listed path replaces the one before it from its first marker's level", () => {
    for (const [cited, paths] of [
      [`${usc}(a)(1), (2)`, "(a)(1) (a)(2)"],
      [`${usc}(a)(1)(A), (B)`, "(a)(1)(A) (a)(1)(B)"],
      [`${usc}(a)(1), (b)(2)`, "(a)(1) (b)(2)"],
      [`${usc}(a)(1)(A), (a)(1)(B)`, "(a)(1)(A) (a)(1)(B)"],
      [`${usc}(a)(i), (b)(ii)`, "(a)(i) (b)(ii)"],
      [`${usc}(a)(1)(A)(i), (ii), and (h)`, "(a)(1)(A)(i) (a)(1)(A)(ii) (h)"],
      [`${usc}(a)(1)(A)(iv) and (v)`, "(a)(1)(A)(iv) (a)(1)(A)(v)"],
      [`${usc}(h) and (i)`, "(h) (i)"],
      [`${usc}(a)(1)(A)(i)(I)-(III)`, "(a)(1)(A)(i)(I) (a)(1)(A)(i)(III)"],
      // `(v)(2)` is a subsection: a clause has no paragraphs.
      [`${usc}(a)(1)(A)(ii), (v)(2)`, "(a)(1)(A)(ii) (v)(2)"],
      // The marker after it decides the one before.
      [
        `${usc}(a)(1)(A)(i), (v), (vi)`,
        "(a)(1)(A)(i) (a)(1)(A)(v) (a)(1)(A)(vi)",
      ],
      // The regulations number (a)(1)(i)(A).
      [`${cfr}(a)(4)(v), (g)`, "(a)(4)(v) (g)"],
      [`${cfr}(a)(4)(ii) and (c)`, "(a)(4)(ii) (c)"],
      [`${cfr}(a)(1)(i)(A) and (ii)`, "(a)(1)(i)(A) (a)(1)(ii)"],
      // A scan prints the digit as a letter.
      [`${usc}(a)(l)(C)(i), (iii)`, "(a)(1)(C)(i) (a)(1)(C)(iii)"],
      [`${cfr}(a)(l)(iv), (vi)(A)`, "(a)(1)(iv) (a)(1)(vi)(A)"],
      [`${cfr}(b)(9)(ii)(B)(l) and (2)`, "(b)(9)(ii)(B)(1) (b)(9)(ii)(B)(2)"],
      [`${usc}(a)(l), (b)(l)(A)`, "(a)(1) (b)(1)(A)"],
      // It stays a letter where a letter can stand, or where the order of the
      // levels leaves no digit either.
      [`${usc}(l)`, "(l)"],
      [`${usc}(l)(l)`, "(l)(l)"],
      [`${usc}(k), (l)`, "(k) (l)"],
      [`${usc}(k), (l) and (m)`, "(k) (l) (m)"],
      [`${usc}(2)(l)`, "(2)(l)"],
      [`${usc}(b)(l)(2)`, "(b)(l)(2)"],
      [`${usc}(a)(7)(A)(i)(l)`, "(a)(7)(A)(i)(l)"],
    ] as const) {
      const section = cited.startsWith(usc) ? "1983" : "404.1520";
      expect([cited, ...keysOf(cited)]).toEqual([
        cited,
        paths
          .split(" ")
          .map((path) => `${section}${path}`)
          .join(" "),
        0,
        0,
        0,
      ]);
    }
  });

  test("a listed path that could stand in two places is left out and counted", () => {
    for (const [cited, paths] of [
      [`${usc}(a)(1)(A)(i) and (v)`, "1983(a)(1)(A)(i)"],
      [`${usc}(a)(1)(A)(ii) and (i)`, "1983(a)(1)(A)(ii)"],
      [`${usc}(u)(1)(A)(iv) and (v)`, "1983(u)(1)(A)(iv)"],
      [`${cfr}(a)(1)(i)(A)(1) and (2)`, "404.1520(a)(1)(i)(A)(1)"],
      // The next entry is read from what both places share.
      [`${usc}(a)(1)(A)(i), (x), (b)(2)`, "1983(a)(1)(A)(i) 1983(b)(2)"],
      // No entry is settled before the one after it is read.
      [
        `${usc}(a)(1)(A)(iv), (v), (w), and (x)`,
        "1983(a)(1)(A)(iv) 1983(w) 1983(x)",
      ],
      [
        `${cfr}(a)(1)(i)(A)(2), (3), and (4)(i)(B)`,
        "404.1520(a)(1)(i)(A)(2) 404.1520(a)(4)(i)(B)",
      ],
      // A reading only few sections reach is not taken for want of another.
      [`${usc}(i)(1) and (ii)`, "1983(i)(1)"],
      [`${usc}(hh), (ii)`, "1983(hh)"],
      [`${usc}(a)(1)(A)(i) and (i)`, "1983(a)(1)(A)(i)"],
      [`${cfr}(b)(l)(i)(A), (l)(ii)`, "404.1520(b)(1)(i)(A)"],
    ] as const) {
      expect([cited, ...keysOf(cited)]).toEqual([cited, paths, 0, 0, 1]);
    }
  });

  test("a path deeper than the codes nest is refused and its list read on", () => {
    const deep = `${usc}(a)(1)(A)(i)(I)(aa)(AA)`;
    const printed = "1983(a)(1)(A)(i)(I)(aa)(AA)";
    for (const [cited, keys, refused] of [
      [`${deep}, (BB)(1)`, `${printed} 1983(a)(1)(A)(i)(I)(aa)(BB)(1)`, 0],
      [
        `${cfr}(a)(1)(i)(A)(1)(i)(I)(aa), (bb)(AA), (cc)`,
        "404.1520(a)(1)(i)(A)(1)(i)(I)(aa) 404.1520(a)(1)(i)(A)(1)(i)(I)(cc)",
        1,
      ],
      [`${deep}(1)-(2)(i), § 1985`, `${printed}(1) 1985`, 1],
    ] as const) {
      expect([cited, ...keysOf(cited)]).toEqual([cited, keys, refused, 0, 0]);
    }
  });

  test("a list past its bound keeps its section and counts its paths", () => {
    const listed = (paths: number) =>
      `${usc}(a)${", (b)(1)".repeat(paths - 1)}, § 1985`;
    const followed = `1983(a)${" 1983(b)(1)".repeat(LISTED_PATHS_MAX - 1)} 1985`;
    expect(keysOf(listed(LISTED_PATHS_MAX))).toEqual([followed, 0, 0, 0]);
    for (const paths of [LISTED_PATHS_MAX + 1, 10 * LISTED_PATHS_MAX]) {
      expect(keysOf(listed(paths))).toEqual(["1983 1985", paths - 1, 0, 0]);
    }
  });

  test("a list with more readings than are followed keeps its section", () => {
    const misprinted = `${cfr}(i)(II)(II), (I)(i)(i)`;
    expect(keysOf(misprinted)).toEqual(["404.1520", 1, 0, 0]);
  });

  test("a text past its bound on listed paths keeps the sections of the rest", () => {
    const pair = `${usc}(a), (b). `;
    expect(keysOf(pair.repeat(TEXT_LISTED_PATHS_MAX) + pair)).toEqual([
      `${"1983(a) 1983(b) ".repeat(TEXT_LISTED_PATHS_MAX)}1983`,
      1,
      0,
      0,
    ]);
  });

  test("a marker no level holds is not part of the list", () => {
    for (const [text, keys, unproven] of [
      [`${usc}(a), (2) the second claim`, "1983(a)", 1],
      [`${usc}; (2) the second claim`, "1983", 0],
    ] as const) {
      expect([text, ...keysOf(text)]).toEqual([text, keys, 0, unproven, 0]);
    }
  });
});

describe("work identity", () => {
  test("names the section as the corpus stores it", () => {
    const [code, regulation, treasury] = [
      "42 U.S.C. § 2000e–2(a)",
      "12 C.F.R. § 1026.18",
      "Treas. Reg. § 1.61-2",
    ].map((text) => locateUsCodeCitations(text)[0]?.work);
    expect(code && usCodeWorkEli(code)).toBe("/us/usc/t42/s2000e-2");
    expect(regulation && usCodeWorkEli(regulation)).toBe(
      "https://www.ecfr.gov/current/title-12/section-1026.18",
    );
    expect(treasury && usCodeWorkEli(treasury)).toBe(
      "https://www.ecfr.gov/current/title-26/section-1.61-2",
    );
  });

  test("a canonical identifier round-trips; any other text is none", () => {
    for (const identifier of [
      "42 U.S.C. 1983",
      "42 U.S.C. 2000e-2",
      "12 C.F.R. 1026.18",
      "26 C.F.R. 1.401(k)-1",
    ]) {
      const work = parseUsCodeWorkIdentifier(identifier);
      expect(work === null ? null : usCodeWorkIdentifier(work)).toBe(
        identifier,
      );
    }
    for (const other of [
      "42 U.S.C. § 1983",
      "42 USC 1983",
      "55 U.S.C. 1",
      "12 C.F.R. 1026",
      "42 U.S.C. 1983 ",
    ]) {
      expect(parseUsCodeWorkIdentifier(other)).toBeNull();
    }
  });
});

describe("references and anchors", () => {
  const referenceOf = (text: string) => {
    const [citation] = locateUsCodeCitations(text);
    return citation === undefined ? null : usCodeReference(citation);
  };

  test("a section keeps its number whole, and its path as printed", () => {
    expect(referenceOf("12 C.F.R. § 1026.18(c)(1)")).toEqual({
      unit: "section",
      section: 1026,
      sectionSuffix: ".18",
      subsection: "(c)(1)",
      letter: null,
      point: null,
      sentence: null,
      openEnded: false,
    });
    expect(referenceOf("42 U.S.C. § 2000e-2")).toMatchObject({
      section: 2000,
      sectionSuffix: "e-2",
      subsection: null,
    });
  });

  test("anchors are relative to the section and cut on `/`", () => {
    const cases = [
      ["42 U.S.C. § 1983", "s1983"],
      ["42 U.S.C. § 1983(a)(1)(A)", "s1983/a/1/A"],
      ["42 U.S.C. § 2000e-2(a)", "s2000e-2/a"],
      ["12 C.F.R. § 1026.18(c)(1)(i)", "s1026.18/c/1/i"],
      ["26 C.F.R. § 1.61-2(a)(4)", "s1.61-2/a/4"],
    ] as const;
    for (const [text, anchor] of cases) {
      const reference = referenceOf(text);
      expect(reference === null ? null : usCodeAnchor(reference)).toBe(anchor);
      expect(parseUsCodeAnchor(anchor)).toEqual(
        reference === null ? null : { ...reference, openEnded: false },
      );
    }
  });

  test("an anchor that is not a section path parses to nothing", () => {
    for (const anchor of ["", "1983", "s", "s1983/", "s1983/a(1)", "par_5"]) {
      expect(parseUsCodeAnchor(anchor)).toBeNull();
    }
  });

  test("normalizing keeps a reference the codes could print and refuses the rest", () => {
    const reference = referenceOf("42 U.S.C. § 1983(a) et seq.");
    expect(reference).not.toBeNull();
    if (reference === null) {
      return;
    }
    expect(normalizeUsCodeReference(reference)).toEqual(reference);
    expect(
      normalizeUsCodeReference({ ...reference, sectionSuffix: "e–2" }),
    ).toMatchObject({
      sectionSuffix: "e-2",
    });
    expect(normalizeUsCodeReference({ ...reference, letter: "a" })).toBeNull();
    expect(
      normalizeUsCodeReference({ ...reference, unit: "article" }),
    ).toBeNull();
    expect(
      normalizeUsCodeReference({ ...reference, subsection: "a)(1" }),
    ).toBeNull();
  });

  test("a printed reference without its work parses", () => {
    expect(parseUsCodeReference("§ 1983(a)(1)")).toMatchObject({
      section: 1983,
      sectionSuffix: null,
      subsection: "(a)(1)",
    });
    expect(parseUsCodeReference("1026.18(c)")).toMatchObject({
      section: 1026,
      sectionSuffix: ".18",
      subsection: "(c)",
    });
    expect(parseUsCodeReference("§ 2000e–2")).toMatchObject({
      section: 2000,
      sectionSuffix: "e-2",
    });
    for (const other of ["", "§", "§ a", "1983 claims"]) {
      expect(parseUsCodeReference(other)).toBeNull();
    }
  });

  test("prints the reference as US courts write it", () => {
    const reference = referenceOf("12 C.F.R. § 1026.18(c)(1) et seq.");
    expect(reference === null ? null : formatUsCodeReference(reference)).toBe(
      "§ 1026.18(c)(1) et seq.",
    );
  });
});
