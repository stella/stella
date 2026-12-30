import { expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { PROVISION_CITATION_GRAMMARS } from "@stll/legal-atlas/provision-citation-grammars";
import * as identities from "@stll/legal-atlas/provision-key";
import { US_CODE_READER_REVISION } from "@stll/legal-atlas/us-code-citations";
import { assertProperty, propertySeed } from "@stll/property-testing";

import { PROVISION_KEYS_MAX_COUNT } from "@/api/lib/case-law/provision-keys";
import {
  countUsProvisionKeys,
  emptyUsProvisionKeyCounts,
  US_CITATIONS_MAX_DISTINCT,
  usProvisionKeysOfTexts,
} from "@/api/lib/case-law/us-provision-keys";

const OPINION = [
  "Plaintiff sued under 42 U.S.C. § 1983 and 42 U.S.C. §§ 2000e-2(a)(1), 2000e-5(b).",
  "The rule, 12 C.F.R. § 1026.18(c), and Treas. Reg. § 1.61-2(a)(4)(iii) do not apply.",
  "Treas. Reg. § 1.401(k)-1(a)(1).",
  "Section 1915A of title 28, United States Code, and 28 U.S.C. § 1915A(b) do.",
  "See 42 U.S.C. §§ 1981-1983; 12 C.F.R. pt. 1026; 36 U.S.C. § 100101.",
  "Jurisdiction rests on 28 U.S.C. §§ 1331–32.",
].join("\n\n");

/** What each reader revision makes of the same opinion. */
const READ_AT_REVISION = {
  8: {
    keys: [
      "12 C.F.R. 1026.18|s1026.18",
      "12 C.F.R. 1026.18|s1026.18/c",
      "26 C.F.R. 1.401(k)-1|s1.401(k)-1",
      "26 C.F.R. 1.401(k)-1|s1.401(k)-1/a",
      "26 C.F.R. 1.401(k)-1|s1.401(k)-1/a/1",
      "26 C.F.R. 1.61-2|s1.61-2",
      "26 C.F.R. 1.61-2|s1.61-2/a",
      "26 C.F.R. 1.61-2|s1.61-2/a/4",
      "26 C.F.R. 1.61-2|s1.61-2/a/4/iii",
      "28 U.S.C. 1331|s1331",
      "28 U.S.C. 1332|s1332",
      "28 U.S.C. 1915a|s1915a",
      "28 U.S.C. 1915a|s1915a/b",
      "36 U.S.C. 100101|s100101",
      "42 U.S.C. 1981a|s1981a",
      "42 U.S.C. 1981|s1981",
      "42 U.S.C. 1982|s1982",
      "42 U.S.C. 1983|s1983",
      "42 U.S.C. 2000e-2|s2000e-2",
      "42 U.S.C. 2000e-2|s2000e-2/a",
      "42 U.S.C. 2000e-2|s2000e-2/a/1",
      "42 U.S.C. 2000e-5|s2000e-5",
      "42 U.S.C. 2000e-5|s2000e-5/b",
    ],
    dropped: 0,
    droppedCitations: 0,
    ranges: 2,
    expandedRanges: 2,
    endsOnlyRanges: 0,
    skippedRanges: 0,
    refused: 1,
    unproven: 0,
    undecided: 0,
  },
};

test("a reader revision gives an opinion one set of keys", () => {
  expect(usProvisionKeysOfTexts([OPINION])).toEqual(
    READ_AT_REVISION[US_CODE_READER_REVISION],
  );
});

test("a section any edition cites is a key of the decision", () => {
  const editions = [
    "The claim rests on 42 U.S.C. § 1983.",
    "The claim rests on 42 U.S.C. § 1983 and 28 U.S.C. § 1331(a).",
    "The claim rests on 5 U.S.C. § 552(b)(6).",
  ];
  const apart = editions.flatMap(
    (edition) => usProvisionKeysOfTexts([edition]).keys,
  );
  const { keys } = usProvisionKeysOfTexts(editions);
  expect(keys).toEqual([...new Set(apart)].toSorted());
  expect(keys).toContain("5 U.S.C. 552|s552/b/6");
  expect(usProvisionKeysOfTexts(editions.toReversed()).keys).toEqual(keys);
  expect(usProvisionKeysOfTexts([]).keys).toEqual([]);
});

test("a run counts its decisions, the keys they kept and what gave none", () => {
  const counts = emptyUsProvisionKeyCounts();
  countUsProvisionKeys(counts, null);
  countUsProvisionKeys(counts, usProvisionKeysOfTexts([OPINION]));
  const sections = PROVISION_KEYS_MAX_COUNT + 3;
  countUsProvisionKeys(
    counts,
    usProvisionKeysOfTexts([
      Array.from(
        { length: sections },
        (_, index) => `42 U.S.C. § ${String(1000 + index)}.`,
      ).join(" "),
    ]),
  );
  expect(counts).toEqual({
    decisions: 2,
    keys:
      READ_AT_REVISION[US_CODE_READER_REVISION].keys.length +
      PROVISION_KEYS_MAX_COUNT,
    cappedDecisions: 1,
    droppedKeys: 3,
    droppedCitations: 0,
    ranges: 2,
    expandedRanges: 2,
    endsOnlyRanges: 0,
    skippedRanges: 0,
    refused: 1,
    unproven: 0,
    undecided: 0,
  });
});

test("what a text leaves open gives no key and is counted", () => {
  expect(
    usProvisionKeysOfTexts([
      "42 U.S.C. § 1983, 100 Stat. 1234. 42 U.S.C. § 1396a(a)(1)(A)(i) and (v).",
    ]),
  ).toMatchObject({
    keys: [
      "42 U.S.C. 1396a|s1396a",
      "42 U.S.C. 1396a|s1396a/a",
      "42 U.S.C. 1396a|s1396a/a/1",
      "42 U.S.C. 1396a|s1396a/a/1/A",
      "42 U.S.C. 1396a|s1396a/a/1/A/i",
      "42 U.S.C. 1983|s1983",
    ],
    unproven: 1,
    undecided: 1,
  });
});

test("a page links the works a decision is keyed by", async () => {
  await assertProperty(
    "a page links the works a decision is keyed by",
    fc.property(
      fc.constantFrom(
        "28 U.S.C. % 1331",
        "42 U.S.C. % 2000e",
        "43 U.S.C. % 315a",
        "26 U.S.C. % 61",
        "20 C.F.R. % 404.1545",
        "46 C.F.R. % 67.07",
        "48 C.F.R. % 31.205",
        "49 C.F.R. % 178.340",
      ),
      fc.constantFrom("§", "§§", "sec."),
      fc.constantFrom("-", "\u2013", " \u2014 ", ".", ", ", "(a)-"),
      fc.integer({ min: 1, max: 9999 }).map(String),
      fc.constantFrom(".", " The court", " claims", ".2 The", "(b)"),
      (cited, marker, separator, tail, following) => {
        const text = `${cited.replace("%", () => marker)}${separator}${tail}${following}`;
        const { keys, ranges } = usProvisionKeysOfTexts([text]);
        // A range is keyed by the sections between its ends as well.
        fc.pre(ranges === 0);
        expect([
          text,
          ...[
            ...new Set(keys.map((key) => key.slice(0, key.indexOf("|")))),
          ].toSorted(),
        ]).toEqual([
          text,
          ...[
            ...new Set(
              PROVISION_CITATION_GRAMMARS.USA.locateAbbreviatedProvisions(
                text,
              ).map(({ abbreviation }) => abbreviation.canonicalAbbreviation),
            ),
          ].toSorted(),
        ]);
      },
    ),
    { numRuns: 1000, seed: propertySeed() },
  );
});

test("a citation printed again changes neither the keys nor what the bound drops", () => {
  const sections = (count: number, first = 1000) =>
    Array.from(
      { length: count },
      (_, index) => `42 U.S.C. § ${String(first + index)}.`,
    );
  const full = sections(US_CITATIONS_MAX_DISTINCT);
  const once = usProvisionKeysOfTexts([full.join(" ")]);
  expect(once.droppedCitations).toBe(0);
  expect(
    usProvisionKeysOfTexts([[...full, ...full, ...full].join(" ")]),
  ).toEqual(once);
  // Past the bound the first citations printed are the ones that count.
  const past = usProvisionKeysOfTexts([
    [...full, ...sections(2, 90_000), ...full].join(" "),
  ]);
  expect(past).toEqual({ ...once, droppedCitations: 2 });
  const counts = emptyUsProvisionKeyCounts();
  countUsProvisionKeys(counts, past);
  expect(counts).toMatchObject({ cappedDecisions: 1, droppedCitations: 2 });
});

test("past the bound the citations of the earlier editions are the ones kept", () => {
  const edition = (first: number) =>
    Array.from(
      { length: US_CITATIONS_MAX_DISTINCT },
      (_, index) => `42 U.S.C. § ${String(first + index)}.`,
    ).join(" ");
  const primary = edition(5000);
  const other = edition(1000);
  expect(usProvisionKeysOfTexts([primary, other])).toEqual({
    ...usProvisionKeysOfTexts([primary]),
    droppedCitations: US_CITATIONS_MAX_DISTINCT,
  });
});

const sectionKeysOf = (text: string) => {
  const { keys, expandedRanges, endsOnlyRanges, skippedRanges } =
    usProvisionKeysOfTexts([text]);
  return {
    sections: keys.map((key) => key.slice(key.lastIndexOf("|") + 2)),
    counts: [expandedRanges, endsOnlyRanges, skippedRanges],
  };
};

test("a range of up to fifty sections gives each of them a key, a wider one its ends", () => {
  // Sections 1331 to 1400 of title 28 are fifty, 1401 the next.
  const fifty = sectionKeysOf("28 U.S.C. §§ 1331-1400.");
  expect(fifty.sections).toHaveLength(50);
  expect(fifty.sections).toContain("1367");
  expect(fifty.counts).toEqual([1, 0, 0]);
  expect(sectionKeysOf("28 U.S.C. §§ 1331-1401.")).toEqual({
    sections: ["1331", "1401"],
    counts: [0, 1, 0],
  });
  // An end the Code does not print leaves nothing to count between.
  expect(sectionKeysOf("41 U.S.C. §§ 601-613.")).toEqual({
    sections: ["601", "613"],
    counts: [0, 1, 0],
  });
  // A range of regulations has no list of its sections.
  expect(sectionKeysOf("20 C.F.R. §§ 404.1520-404.1530.")).toEqual({
    sections: ["404.1520", "404.1530"],
    counts: [0, 0, 0],
  });
});

test("a range printed again, or with paths at its ends, is expanded once", () => {
  expect(
    sectionKeysOf("42 U.S.C. §§ 1981-83; 42 U.S.C. §§ 1981-1983(a)."),
  ).toEqual({
    sections: ["1981a", "1981", "1982", "1983", "1983/a"],
    counts: [1, 0, 0],
  });
});

test("ranges that would pass the bound on keys are all left at their ends", () => {
  const cited = (count: number) =>
    Array.from(
      { length: count },
      (_, index) => `42 U.S.C. § ${String(20_001 + index)}.`,
    ).join(" ");
  const range = "42 U.S.C. §§ 1981-83. 28 U.S.C. §§ 1331-32.";
  // Six keys of the two ranges: 1981, 1981a, 1982, 1983, 1331 and 1332.
  const fits = usProvisionKeysOfTexts([
    `${range} ${cited(PROVISION_KEYS_MAX_COUNT - 6)}`,
  ]);
  expect(fits.keys).toHaveLength(PROVISION_KEYS_MAX_COUNT);
  expect(fits).toMatchObject({ dropped: 0, expandedRanges: 2 });
  const passes = usProvisionKeysOfTexts([
    `${range} ${cited(PROVISION_KEYS_MAX_COUNT - 5)}`,
  ]);
  expect(passes.keys).toHaveLength(PROVISION_KEYS_MAX_COUNT - 1);
  expect(passes.keys).not.toContain("42 U.S.C. 1982|s1982");
  expect(passes).toMatchObject({
    dropped: 0,
    expandedRanges: 0,
    skippedRanges: 2,
  });
});

test("appendices never displace printed sections, deep paths or range interiors", () => {
  const appendix = "12 CFR Supplement I to Part 1026.";
  const sections = Array.from(
    { length: US_CITATIONS_MAX_DISTINCT },
    (_, i) => `42 U.S.C. § ${String(3000 + i)}.`,
  );
  for (const tail of ["42 U.S.C. §§ 1981-82.", "42 U.S.C. § 1983(a)(1).", ""]) {
    const printed =
      tail === ""
        ? sections
        : [...sections.slice(0, PROVISION_KEYS_MAX_COUNT - 3), tail];
    const previous = usProvisionKeysOfTexts(printed);
    expect(previous.keys).toHaveLength(PROVISION_KEYS_MAX_COUNT);
    if (tail.includes("1981")) {
      expect(previous.keys).toContain("42 U.S.C. 1981a|s1981a");
    }
    expect(
      usProvisionKeysOfTexts([appendix, ...printed, appendix]),
    ).toMatchObject({
      keys: previous.keys,
      dropped: previous.dropped + 1,
      droppedCitations: 0,
      expandedRanges: previous.expandedRanges,
      skippedRanges: previous.skippedRanges,
    });
  }
  const remaining = usProvisionKeysOfTexts([
    appendix,
    ...sections.slice(0, PROVISION_KEYS_MAX_COUNT - 1),
    "10 CFR pt. 2, app. B.",
  ]);
  expect(remaining.keys).toContain('[12,"1026","Supplement I to Part 1026"]|');
  expect(remaining.dropped).toBe(1);
});

test("the appendix budget is distinct, bounded and subordinate to sections", () => {
  const cited = Array.from(
    { length: US_CITATIONS_MAX_DISTINCT + 1 },
    (_, i) => `14 CFR pt. ${String(i + 1)}, SFAR No. 118.`,
  );
  const result = usProvisionKeysOfTexts([...cited, "42 USC 1983."]);
  expect(result.keys).toHaveLength(PROVISION_KEYS_MAX_COUNT);
  expect(result.keys).toContain("42 U.S.C. 1983|s1983");
  expect(result.keys).toContain(
    '[14,"1","Special Federal Aviation Regulation No. 118"]|',
  );
  expect(result.droppedCitations).toBe(1);
  expect(result.dropped).toBe(
    US_CITATIONS_MAX_DISTINCT - PROVISION_KEYS_MAX_COUNT + 1,
  );
});

test("one appendix printed repeatedly is minted once across editions", () => {
  const mint = spyOn(identities, "appendixRefOf");
  try {
    const { keys } = usProvisionKeysOfTexts([
      "12 CFR pt. 1026, Supp. I. ".repeat(10_000),
      "12 CFR Supplement I to Part 1026.",
    ]);
    expect(keys).toEqual(['[12,"1026","Supplement I to Part 1026"]|']);
    expect(mint).toHaveBeenCalledTimes(1);
  } finally {
    mint.mockRestore();
  }
});
