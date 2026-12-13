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
  locateUsCodeCitations,
  US_CODE_READER_REVISION,
  usCodeAnchor,
  usCodeReference,
  usCodeWorkEli,
  usCodeWorkIdentifier,
  usSectionIdentity,
} from "./us-code-citations";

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
  2: "8a592238ba59bbc3ec19d5acfbd418b9ffee463ee37785174ebd1a54e09037ce",
};

test("the revision pins citation spans, targets and publisher identities", () => {
  const citations = revisionFixture.texts.map((text) =>
    locateUsCodeCitations(text).map((citation) => {
      const reference = usCodeReference(citation);
      return {
        citation,
        identifier: usCodeWorkIdentifier(citation.work),
        eli: usCodeWorkEli(citation.work),
        reference,
        anchor: reference === null ? null : usCodeAnchor(reference),
      };
    }),
  );
  const identities = revisionFixture.addresses.map(usSectionIdentity);
  expect(sha256Hex(JSON.stringify({ citations, identities }))).toBe(
    readerDigests[US_CODE_READER_REVISION],
  );
});

const readSnippet = (text: string) =>
  locateUsCodeCitations(text).map((citation) => [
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
        citations: readSnippet(snippet.text),
      }).toEqual(golden[index] ?? { opinionId: -1, citations: [] });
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
