import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  US_CODE_CONCURRENT_SECTIONS,
  usCodeWorkIdentifier,
  usSectionIdentity,
} from "@stll/legal-atlas/us-code-citations";
import { US_CODE_SECTION_LIST } from "@stll/legal-atlas/us-code-section-list";
import { assertProperty } from "@stll/property-testing";

import {
  readUsProvisionFilter,
  type UsProvisionRefusalReason,
} from "./us-provision-filter";
import { usProvisionKeysOfTexts } from "./us-provision-keys";

type Provision = { title: number; section: string; path: readonly string[] };

const printed = ({ title, section, path }: Provision): string =>
  `${String(title)} U.S.C. § ${section}${path.map((label) => `(${label})`).join("")}`;

/** Sections whose numbers begin with one another, so a cut anywhere shows. */
const SECTIONS = [
  "2000",
  "2000e",
  "2000e-1",
  "2000e-16",
  "2000e-16a",
  "2000e-2",
  "1983",
  "198",
];

// A dashed number names one section only where its title lists it; the
// refusals of unlisted ones are pinned by the table below.
const provision = fc
  .record({
    title: fc.constantFrom(4, 42),
    section: fc.constantFrom(...SECTIONS),
    path: fc.array(fc.constantFrom("a", "A", "1", "10", "i", "I", "b"), {
      maxLength: 4,
    }),
  })
  .filter(
    ({ title, section }) =>
      !section.includes("-") || US_CODE_SECTION_LIST.names(title, section),
  );

const cites = (cited: Provision, asked: Provision): boolean =>
  cited.title === asked.title &&
  cited.section === asked.section &&
  asked.path.length <= cited.path.length &&
  asked.path.every((label, index) => cited.path[index] === label);

const filterKeyOf = (text: string): string => {
  const read = readUsProvisionFilter(text);
  return read.type === "resolved"
    ? read.key
    : panic(`${text} is refused: ${read.reason}`);
};

describe("readUsProvisionFilter", () => {
  test("a filter matches the decisions citing its section and path, and no others", async () => {
    await assertProperty(
      "a filter matches the decisions citing its section and path, and no others",
      fc.property(
        fc.array(fc.array(provision, { minLength: 1, maxLength: 4 }), {
          minLength: 1,
          maxLength: 4,
        }),
        provision,
        fc.nat(),
        (decisions, other, seed) => {
          // Half the filters ask for a prefix of what some decision cites.
          const cited = decisions.flat();
          const source = cited[seed % cited.length] ?? other;
          for (const asked of [
            other,
            ...Array.from({ length: source.path.length + 1 }, (_, depth) => ({
              ...source,
              path: source.path.slice(0, depth),
            })),
          ]) {
            const key = filterKeyOf(printed(asked));
            expect(
              decisions.map((citations) =>
                usProvisionKeysOfTexts([
                  citations
                    .map((one) => `The claim arises under ${printed(one)}.`)
                    .join(" "),
                ]).keys.includes(key),
              ),
            ).toEqual(
              decisions.map((citations) =>
                citations.some((one) => cites(one, asked)),
              ),
            );
          }
        },
      ),
    );
  });

  test.each([
    ["42 U.S.C. § 2000e-2(a)(1)", "42 U.S.C. 2000e-2|s2000e-2/a/1"],
    ["17 U.S.C. 107", "17 U.S.C. 107|s107"],
    // A dashed section is one section, whatever sign it is printed under.
    ["48 U.S.C. §§ 1424-2", "48 U.S.C. 1424-2|s1424-2"],
    ["42 U.S.C. §§ 1395w-4", "42 U.S.C. 1395w-4|s1395w-4"],
    ["  42 U.S.C. § 2000e–2(a)(1)(A).  ", "42 U.S.C. 2000e-2|s2000e-2/a/1/A"],
    [
      "section 1915A(b)(1) of title 28, United States Code",
      "28 U.S.C. 1915a|s1915a/b/1",
    ],
  ])("%s asks for one key", (text, key) => {
    expect(readUsProvisionFilter(text)).toMatchObject({
      type: "resolved",
      key,
    });
  });

  test.each<[string, UsProvisionRefusalReason]>([
    ["§ 1983", "no_section"],
    ["civil rights", "no_section"],
    ["15 U.S.C. ch. 2", "no_section"],
    ["42 U.S.C. §§ 1981-1983", "range"],
    ["28 U.S.C. §§ 1331–32", "range"],
    ["42 U.S.C. §§ 1981-83", "range"],
    ["28 U.S.C. §§ 1331 to 32", "range"],
    ["28 U.S.C. §§ 1331 — 32", "range"],
    ["28 U.S.C. §§ 1915-15a", "range"],
    ["42 U.S.C. §§ 1981(a)-83(b)", "range"],
    // Unlisted dashed forms whose ends are both listed.
    ["28 U.S.C. § 1331-2", "range"],
    ["28 U.S.C. § 2201-02", "range"],
    // Neither a section the Code prints nor one range for certain.
    ["42 U.S.C. § 2000-5", "no_section"],
    ["42 U.S.C. § 1983.25", "no_section"],
    ["48 C.F.R. §§ 15.301-308", "no_section"],
    ["42 U.S.C. § 2000e-2(a)(1)-(2)", "range"],
    ["42 U.S.C. § 1983 et seq.", "range"],
    ["28 U.S.C. §§ 1331, 1332", "several_provisions"],
    ["42 U.S.C. § 1396a(a)(1), (2)", "several_provisions"],
    ["42 U.S.C. § 1983 and 1985", "several_provisions"],
    ["42 U.S.C. § 1983; 42 U.S.C. § 1983", "several_provisions"],
    ["42 U.S.C. § 2000e-2 (a)(1)", "unread_text"],
    ["28 U.S.C. § 1331 (2018)", "unread_text"],
    ["fair use under 17 U.S.C. § 107", "unread_text"],
    ["42 U.S.C. § 1983 note", "unread_text"],
    ["26 C.F.R. § 1.61-2(a)", "regulation"],
  ])("%s is refused as %s", (text, reason) => {
    expect(readUsProvisionFilter(text)).toEqual({ type: "refused", reason });
  });

  test("a path longer than any key is refused, not cut", () => {
    expect(
      readUsProvisionFilter(`42 U.S.C. § 1983${"(a)".repeat(128)}`),
    ).toEqual({ type: "refused", reason: "too_deep" });
  });

  test.each([...US_CODE_CONCURRENT_SECTIONS])(
    "%s, printed twice under its number, is refused at any depth",
    (address) => {
      const identity = usSectionIdentity(address);
      const section =
        identity.type === "section"
          ? usCodeWorkIdentifier(identity.work)
          : panic(`${address} names no section`);
      for (const path of ["", "(a)"]) {
        expect(readUsProvisionFilter(`${section}${path}`)).toEqual({
          type: "refused",
          reason: "printed_twice",
        });
      }
    },
  );
});

test.each([
  ["12 C.F.R. pt. 1026, Supp. I", '[12,"1026","Supplement I to Part 1026"]|'],
  ["12 CFR pt. 1026, app. A(1)", '[12,"1026","Appendix A(1) to Part 1026"]|'],
  ["10 CFR pt. 2, app. B", '[10,"2","Appendix B to 10 CFR Part 2"]|'],
  ["31 CFR ch. V, app. A", '[31,null,"Appendix A to Chapter V"]|'],
  ["Appendix A to Chapter V, Title 31", '[31,null,"Appendix A to Chapter V"]|'],
  [
    "14 CFR pt. 107, SFAR No. 118",
    '[14,"107","Special Federal Aviation Regulation No. 118"]|',
  ],
  [
    "14 CFR pt. 125, SFAR No. 118",
    '[14,"125","Special Federal Aviation Regulation No. 118"]|',
  ],
])("%s names one exact term in prose", (citation, key) => {
  expect(filterKeyOf(citation)).toBe(key);
  for (const prose of [
    `See ${citation}. 42 U.S.C. § 1983.`,
    `Under ${citation}, 42 U.S.C. § 1983 applies.`,
    `See 42 U.S.C. § 1983 (${citation}).`,
  ]) {
    expect(usProvisionKeysOfTexts([prose]).keys).toEqual([
      "42 U.S.C. 1983|s1983",
      key,
    ]);
    expect(readUsProvisionFilter(prose).type).toBe("refused");
  }
});

test("an overlong appendix term is refused by both lookup and projection", () => {
  const part = "1".repeat(32);
  const designation = Array.from({ length: 5 }, () => "A".repeat(16)).join(
    " through ",
  );
  const citation = `12 CFR Appendixes ${designation} (North) to Subpart ${"B".repeat(32)} of Part ${part}`;
  expect(readUsProvisionFilter(citation)).toEqual({
    type: "refused",
    reason: "too_deep",
  });
  expect(usProvisionKeysOfTexts([citation])).toMatchObject({
    keys: [],
    refused: 1,
  });
});

describe("appendix boundaries", () => {
  const supplement = "12 CFR pt. 1026, Supp. I";
  const chapter = "Appendix A to Chapter V, Title 31";
  test.each([
    " and the commentary",
    ", the court held",
    " and held",
    ", however,",
  ])("stops before %s", (suffix) => {
    const prose = supplement + suffix;
    expect(usProvisionKeysOfTexts([prose]).keys).toEqual([
      filterKeyOf(supplement),
    ]);
    expect(readUsProvisionFilter(prose).type).toBe("refused");
  });
  test("a comma between two appendix citations preserves both", () => {
    const text = `${supplement}, ${chapter}`;
    expect(usProvisionKeysOfTexts([text]).keys).toEqual([
      filterKeyOf(supplement),
      filterKeyOf(chapter),
    ]);
    expect(readUsProvisionFilter(text).type).toBe("refused");
  });
  test("a section sign may touch the part number", () => {
    const text = "12 CFR §1026, Supp. I";
    expect(usProvisionKeysOfTexts([text]).keys).toEqual([filterKeyOf(text)]);
  });
});
