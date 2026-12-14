/**
 * The reader against real federal opinions: snippets of published opinions
 * of the Supreme Court and every court of appeals, as CourtListener's search
 * returned them for the two codes' spellings (see the fixture's provenance).
 * The golden file records what was located in each, reviewed line by line;
 * a change to the reader shows up here as the lines it changes.
 */

import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/node";

import {
  type LocatedUsCodeCitation,
  locateUsCodeCitations,
  readUsCodeCitations,
  US_CODE_READER_REVISION,
  usCodeAnchor,
  usCodeReference,
  usCodeWorkEli,
  usCodeWorkIdentifier,
  usSectionIdentity,
} from "./us-code-citations";
import { US_CODE_SECTION_LIST } from "./us-code-section-list";

const FIXTURES = new URL("__fixtures__/", import.meta.url);

const snippetSchema = v.object({
  opinionId: v.number(),
  court: v.string(),
  dateFiled: v.string(),
  text: v.string(),
});

const goldenSchema = v.array(
  v.object({
    opinionId: v.number(),
    citations: v.array(v.tuple([v.string(), v.string()])),
  }),
);

const snippets = new TextDecoder()
  .decode(
    Bun.gunzipSync(
      await Bun.file(
        new URL("us-code-citations.courtlistener.ndjson.gz", FIXTURES),
      ).bytes(),
    ),
  )
  .trim()
  .split("\n")
  .map((line) => v.parse(snippetSchema, JSON.parse(line)));

const golden = v.parse(
  goldenSchema,
  JSON.parse(
    await Bun.file(
      new URL("us-code-citations.courtlistener.golden.json", FIXTURES),
    ).text(),
  ),
);

const revisionCases = [
  "23 Order\n24 Facts\n25 Background\n26 Analysis\n27 See\n28 U.S.C. § 2255",
  "23 Order\n24 Facts\n25 Background\n26 Analysis\n27 under 42\n28 U.S.C. § 1983",
  "1 Order\n2 Facts\n3 Background\n4 Analysis\n5 See\n6 CFR § 1.1",
  "16 U.S.C. § 1a-10",
  "section 1915A of title 28, United States Code",
  "42 U.S.C. §§ 1981-1983",
  "28 U.S.C. §§ 1331–32, 1441-46 and 1391(a)",
  "28 U.S.C. § 2201-02",
  "43 U.S.C. § 270-3",
  "28 U.S.C. §§ 1915-15a; 42 U.S.C. §§ 1981(a) to 83(b), § 2201-02",
  "42 U.S.C. §§ 5714-21-25; 42 U.S.C. § 2000e — 5(f)(1); 49 U.S.C. §§ 80101-80116",
  "22 U.S.C. §§ 2291-4, 2291-5",
  "section 2201-02 of title 28, United States Code",
  "24 Order\n25 Discussion\n26 28 U.S.C. §§ 1331,\n27 1332 and\n28 1391(a)\n1 Conclusion",
  "3 | Order\n4 | Facts\nA heading\n\n5 | Background\n6 | Analysis\nAnother heading\n7 | See 28 U.S.C. §\n8 | 1391(a)",
  "42 U.S.C. §§\n1981 (equal rights)\n1982 (property)\n1983 (civil action)\n1984 (omitted)\n1985 (conspiracy)\n1986 (neglect)",
  "28 U.S.C.\n19 § 1391(a)(1)",
  "28 U.S.C. §\n19 1391(a)(1)",
  "28 U.S.C.\n19(a)",
  "28 U.S.C.\n8 || § 1915A(b)",
  "28 U.S.C. §\n27\n\n1 The motion was granted.",
  "9 U.S.C. §\n\n4.",
  "15 U.S.C. § 168111",
  "15 U.S.C. § 80a-35(b)",
  "36 U.S.C. § 100101 and section 100301 of title 54, United States Code",
  "42 U.S.C. §§ 300ff–101, 300ff–111",
  "16 U.S.C. § 8–1",
  "26 C.F.R. § 1.401(k)-1(a)(1) and (2)",
  "42 U.S.C. § 2000e–2 et seq.",
  "42 U.S.C. § 1983(a)(1)(A)(i)(I)(aa)(AA), (BB)(1) and (CC)(b)(c)",
  "9 U.S.C. §§\n10 and\n11 and\n12 and\n13 and\n14 and\n15.",
  // A listed path, by the level of its first marker.
  "42 U.S.C. § 1983(a)(1), (2)",
  "42 U.S.C. § 1983(a)(1)(A), (B)",
  "42 U.S.C. § 1983(a)(1), (b)(2)",
  "42 U.S.C. § 1983(a)(i), (b)(ii)",
  "42 U.S.C. § 1983(a)(1)(A)(iv) and (v)",
  "42 U.S.C. § 1983(a)(1)(A)(ii), (v)(2)",
  "42 U.S.C. § 1983(a)(1)(A)(i), (v), (vi)",
  "42 U.S.C. § 1983(a)(1)(A)(i) and (v)",
  "20 C.F.R. § 404.1520(a)(4)(v), (g)",
  "20 C.F.R. § 404.1520(a)(1)(i)(A)(1) and (2)",
  "20 C.F.R. § 404.1520(a)(1)(i)(A)(1)(i)(I)(aa), (bb)(AA), (cc)",
  "42 U.S.C. § 1983(a)(1)(A)(iv), (v), (w), and (x)",
  "20 C.F.R. § 404.1520(a)(1)(i)(A)(2), (3), and (4)(i)(B)",
  "42 U.S.C. § 1983(i)(1) and (ii)",
  "42 U.S.C. § 1983(a)(l)(C)(i), (iii)",
  "section 636(b)(l) of title 28, 42 U.S.C. § 1396a(k), (l) and (m)",
  `42 U.S.C. § 1983(a)${", (b)(1)".repeat(64)}, § 1985`,
  // A further number, with and without what shows it to be a section.
  "42 U.S.C. § 1983, 100 Stat. 1234",
  "42 U.S.C. § 1983, 2020 WL 12345",
  "42 U.S.C. § 1983, 12-3456",
  "42 U.S.C. § 1983; 1. Background",
  "42 U.S.C. § 1983 and 1985",
  "42 U.S.C. § 1983 and § 1985",
  "42 U.S.C. § 1983 and 1985(3)",
  "42 U.S.C. § 1983 and § 5 of the Clayton Act",
  "42 U.S.C. §§ 1983, 1985",
  "42 U.S.C. §§ 1, 3, 12-3456",
  "42 U.S.C. §§ 1983, 1988, 10/12/2020",
  "42 U.S.C. §§ 1983, 1988, 20-cv-1234",
  "42 U.S.C. §§ 1983, 1988, 2020-1234",
  "42 U.S.C. §§ 1983, 1988, 2020, as amended",
  "42 U.S.C. §§ 1983, 1988, 1. Background",
  "28 U.S.C. §§ 1, 2, 3d ed.",
  "11 U.S.C. §§ 101, 362, 500 dollars",
  "20 C.F.R. § 404.1520, 12.34 percent",
  "42 U.S.C. § 2000e, 2000e-5",
  "15 U.S.C. §§ 78n(d) and 78n(e), 1970, as amended",
  "18 U.S.C. §§ 924(a), 1963.",
  "28 U.S.C.\n24\n\n§ 1915A(a)",
  "42 U.S.C. § 1985(3),7 § 1986,8 § 1988",
  "20 C.F.R. 404.1565 and 416.965, 3.5 percent",
  "42 U.S.C. § 2000e to 2000e-17",
  "42 U.S.C. § 1981 through 1983",
  "42 U.S.C. § 1981 to 1983",
  "42 U.S.C. 2018 ed.",
  "28 U.S.C. 1331 (2018)",
  "FAR 52.212-5 and FAR § 31.204",
  // Ranges, dashed sections, quantities and connectors.
  "28 U.S.C. §§ 1331-32, 1441-1446; 28 U.S.C. §§ 1331-2; 28 U.S.C. § 1331-2",
  "28 U.S.C. § 2201-02; 43 U.S.C. § 270-3; 41 U.S.C. §§ 601-13",
  "42 U.S.C. § 2000e — 5(f)(1); 42 U.S.C. § 2000(e)-17; 15 U.S.C. § 78u-4",
  "42 U.S.C. §§ 5714-21-25; 28 U.S.C. § 1331—1332; 28 U.S.C. §§ 1331-32-33",
  "18 U.S.C. §§ 2 and 111(a) to 120 months in prison",
  "18 U.S.C. §§ 1343, 1344 to 46 months; 18 U.S.C. § 1001 - 5 years",
  "11 U.S.C. §§ 101through150; 11 U.S.C. §§ 101and 362, 365provides",
  "section 2201-02 of title 28, United States Code",
  "HOW FAR 12.500 MILES, FAR § 91.103, FAR 4.5(c)",
];

const revisionFixture = {
  texts: [...revisionCases, ...snippets.map(({ text }) => text)],
  addresses: [
    "/us/usc/t16/s1a–10",
    "/us/usc/t28/s1915A",
    "/us/usc/t36/s100101",
    "/us/usc/t54/s100301",
    "/us/usc/t5/s3598",
    "/us/usc/t5/s3598/other",
    "/us/usc/t5/s4306...4308",
    "/us/usc/t18a/pl/96/456/s9A",
    "/us/usc/t42/s1981-1983",
    "/us/usc/t55/s1",
    "/us/usc/t5/ch1",
    "unknown",
    "https://www.ecfr.gov/current/title-26/section-1.409A-1",
    "https://www.ecfr.gov/current/title-12/part-14/appendix-Appendix%20A",
    "https://www.ecfr.gov/current/title-8/section-103.20-103.36",
  ],
};

const readerDigests = {
  6: "4b7abd57e065f92fc661c46adcfb9c49ac4b6d3877f32f35459901fee110d946",
};

const targetsOf = (citations: readonly LocatedUsCodeCitation[]) =>
  citations.map((citation) => {
    const reference = usCodeReference(citation);
    return {
      citation,
      identifier: usCodeWorkIdentifier(citation.work),
      eli: usCodeWorkEli(citation.work),
      reference,
      anchor: reference === null ? null : usCodeAnchor(reference),
    };
  });

test("the revision pins citation spans, targets and publisher identities", () => {
  const linked = revisionFixture.texts.map((text) =>
    targetsOf(locateUsCodeCitations(text)),
  );
  const keyed = revisionFixture.texts.map((text) => {
    const { citations, ...counts } = readUsCodeCitations(
      text,
      US_CODE_SECTION_LIST,
    );
    return { ...counts, citations: targetsOf(citations) };
  });
  const identities = revisionFixture.addresses.map(usSectionIdentity);
  expect(sha256Hex(JSON.stringify({ linked, keyed, identities }))).toBe(
    readerDigests[US_CODE_READER_REVISION],
  );
});

const readSnippet = (
  text: string,
  citations: readonly LocatedUsCodeCitation[],
) =>
  citations.map((citation) => [
    `${usCodeWorkIdentifier(citation.work)}${citation.path
      .map((label) => `(${label})`)
      .join("")}${citation.openEnded ? " et seq." : ""}`,
    text.slice(citation.start, citation.end),
  ]);

/** Where a located span may open: a title, a Treasury or FAR rule, a listed number, a coordinated path. */
const SPAN_OPENING = /^(?:\d|Title|title|TITLE|[Ss]ection|Treas|FAR|\()/u;

describe("US code citations in federal opinions", () => {
  test("every snippet reads as the reviewed golden file records", () => {
    expect(snippets).toHaveLength(golden.length);
    for (const [index, snippet] of snippets.entries()) {
      expect({
        opinionId: snippet.opinionId,
        citations: readSnippet(
          snippet.text,
          readUsCodeCitations(snippet.text, US_CODE_SECTION_LIST).citations,
        ),
      }).toEqual(golden[index] ?? { opinionId: -1, citations: [] });
    }
  });

  test("a page without the whole list links the same citations", () => {
    for (const { text } of snippets) {
      const { citations } = readUsCodeCitations(text, US_CODE_SECTION_LIST);
      expect(locateUsCodeCitations(text)).toEqual(citations);
    }
  });

  test("the corpus covers the courts and both codes", () => {
    expect(
      new Set(snippets.map(({ court }) => court)).size,
    ).toBeGreaterThanOrEqual(14);
    const located = snippets.flatMap(({ text }) => locateUsCodeCitations(text));
    expect(
      located.filter(({ work }) => work.code === "usc").length,
    ).toBeGreaterThan(150);
    expect(
      located.filter(({ work }) => work.code === "cfr").length,
    ).toBeGreaterThan(100);
  });

  test("located spans open where a citation can, and never overlap", () => {
    for (const { text } of snippets) {
      let previousEnd = 0;
      for (const { start, end } of locateUsCodeCitations(text)) {
        expect(text.slice(start, end)).toMatch(SPAN_OPENING);
        expect(start).toBeGreaterThanOrEqual(previousEnd);
        previousEnd = end;
      }
    }
  });
});
