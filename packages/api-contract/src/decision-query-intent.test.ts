import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { DECISION_DOCKET_GRAMMARS } from "./decision-docket-grammar";
import type { DecisionDocketGrammar } from "./decision-docket-grammar";
import {
  type DecisionIdentifierIntent,
  exactDecisionMatches,
  isWholeEntryIdentifier,
  parseDecisionQuery,
  resolveDecisionIdentity,
  storedDecisionReferenceIntent,
} from "./decision-query-intent";
import { decisionReporterGrammarForJurisdiction } from "./decision-reporter-grammar";

/** Dockets as the corpus's courts print them, one per grammar. */
const canonicalDockets = [
  "22 Cdo 2653/2012",
  "29 NSČR 55/2013",
  "1 As 12/2020",
  "65 A 3/2025",
  "Pl. ÚS 1/20",
  "IV. ÚS 23/05",
  "21 Cdo 470/2017-28",
  "1Cdo/12/2020",
  "4Sžf/12/2019",
  "10Co/123/2019",
  "II CSK 123/19",
  "III AKa 198/23",
  "I ACa 1/2020",
  "C-131/12",
  "T-449/14",
  "C-131/12 P",
  "Case C-131/12",
  "5Ob200/20x",
  "6 Ob 123/21k",
  "Ra 2020/01/0001",
  "G 1/2020",
  "E 123/2019-12",
  "RV/7500368/2026",
] as const;

/** ECLIs as their courts publish them, mixed-case ordinals included. */
const eclis = [
  "ECLI:CZ:NS:2014:22.CDO.2653.2012.1",
  "ECLI:CZ:NSS:2010:3.AFS.41.2008.98",
  "ECLI:CZ:US:2025:Pl.US.32.25.1",
  "ECLI:CZ:US:2020:3.US.1255.18.2",
  "ECLI:EU:C:2014:317",
  "ECLI:SK:NSSR:2020:1234567.1",
  "ECLI:SK:USSR:2019:PL.US.12.2018.1",
] as const;

/** The same identifier with each letter's case chosen independently. */
const recasedOf = (identifier: string) =>
  fc
    .array(fc.boolean(), {
      minLength: identifier.length,
      maxLength: identifier.length,
    })
    .map((upper) =>
      Array.from(identifier, (character, index) =>
        upper[index] === true
          ? character.toUpperCase()
          : character.toLowerCase(),
      ).join(""),
    );

/** A publisher's or a typist's spelling of the same identifier. */
const spellingOf = (identifier: string) =>
  fc
    .record({
      caseFlip: fc.boolean(),
      dash: fc.constantFrom("-", "‑", "–", "−"),
      lead: fc.constantFrom("", " ", " "),
      space: fc.constantFrom(" ", "  ", " ", "  "),
      trail: fc.constantFrom("", " ", "\n"),
    })
    .map(({ caseFlip, dash, lead, space, trail }) => {
      const respaced = identifier
        .replaceAll(" ", () => space)
        .replaceAll("-", () => dash);
      const cased = caseFlip ? respaced.toLowerCase() : respaced;
      return `${lead}${cased}${trail}`;
    });

describe("reading a case-law box entry", () => {
  test("every docket spelling the courts and typists produce is an identifier", async () => {
    await assertProperty(
      "every docket spelling the courts and typists produce is an identifier",
      fc.property(
        fc.constantFrom(...canonicalDockets).chain(spellingOf),
        (entry) => {
          const intent = parseDecisionQuery(entry);
          expect(intent.type).toBe("identifier");
          if (intent.type === "identifier") {
            expect(intent.kind).toBe("docket");
            expect(intent.value).not.toMatch(/\s{2}| |‑/u);
          }
        },
      ),
      {},
    );
  });

  test("an ECLI in any spacing or case is an ECLI", async () => {
    await assertProperty(
      "an ECLI in any spacing or case is an ECLI",
      fc.property(fc.constantFrom(...eclis).chain(spellingOf), (entry) => {
        const intent = parseDecisionQuery(entry);
        expect(intent).toMatchObject({ type: "identifier", kind: "ecli" });
      }),
      {},
    );
  });

  test("a scoped entry is claimed only by that jurisdiction's grammar", () => {
    expect(
      parseDecisionQuery("C-9999/99", {
        grammar: DECISION_DOCKET_GRAMMARS.EU,
      }),
    ).toMatchObject({
      type: "identifier",
      kind: "docket",
    });
    expect(
      parseDecisionQuery("C-9999/99", {
        grammar: DECISION_DOCKET_GRAMMARS.POL,
      }),
    ).toEqual({
      type: "text",
      text: "C-9999/99",
    });
    expect(parseDecisionQuery("C-9999/99", { grammar: null })).toEqual({
      type: "text",
      text: "C-9999/99",
    });
  });

  test("a competition authority decision number names its decision where Polish dockets are read", () => {
    for (const number of ["DOK-1/2020", "RKT-II-12/2019"]) {
      const asReference = storedDecisionReferenceIntent(number);
      expect(
        parseDecisionQuery(number, { grammar: DECISION_DOCKET_GRAMMARS.POL }),
      ).toEqual(asReference);
      expect(parseDecisionQuery(number)).toEqual(asReference);
      expect(
        parseDecisionQuery(number, { grammar: DECISION_DOCKET_GRAMMARS.CZE }),
      ).not.toEqual(asReference);
    }
    // Only a whole entry: words around a number keep it a text search.
    expect(
      parseDecisionQuery("DOK-1/2020 kara", {
        grammar: DECISION_DOCKET_GRAMMARS.POL,
      }),
    ).not.toMatchObject({ kind: "reference" });
    expect(
      parseDecisionQuery("ECLI:EU:C:2099:999", {
        grammar: DECISION_DOCKET_GRAMMARS.POL,
      }),
    ).toMatchObject({
      type: "identifier",
      kind: "ecli",
    });
  });

  test("digit-free slash prose stays text in every jurisdiction", () => {
    const text = "contract and/or obligations";
    for (const grammar of [
      undefined,
      null,
      ...Object.values(DECISION_DOCKET_GRAMMARS),
    ]) {
      expect(parseDecisionQuery(text, { grammar })).toEqual({
        type: "text",
        text,
      });
    }
  });

  test("prose is text, verbatim", async () => {
    const word = fc.stringMatching(/^[a-záčďéěíňóřšťúůýž]{2,12}$/u);
    await assertProperty(
      "prose is text, verbatim",
      fc.property(fc.array(word, { minLength: 2, maxLength: 6 }), (words) => {
        const text = words.join(" ");
        expect(parseDecisionQuery(text)).toEqual({ type: "text", text });
      }),
      {},
    );
    expect(parseDecisionQuery("nájemní smlouva výpověď")).toEqual({
      type: "text",
      text: "nájemní smlouva výpověď",
    });
    expect(parseDecisionQuery("§ 2079")).toEqual({
      type: "text",
      text: "§ 2079",
    });
    expect(parseDecisionQuery("   ")).toEqual({ type: "empty" });
  });
});

const identityOf = (
  entry: string,
  grammar?: DecisionDocketGrammar,
): DecisionIdentifierIntent => {
  const intent = parseDecisionQuery(entry, { grammar });
  return intent.type === "identifier"
    ? intent
    : panic(`Not an identifier: ${entry}`);
};

describe("reading a reporter citation entry", () => {
  const inUsa = { reporters: decisionReporterGrammarForJurisdiction("USA") };

  test("in the reporter jurisdiction a reporter citation is an identifier in its canonical spelling", () => {
    expect(parseDecisionQuery("347 U.S. 483", inUsa)).toEqual({
      type: "identifier",
      kind: "reporter",
      value: "347 U.S. 483",
    });
    expect(parseDecisionQuery("  163 U. S. 537 ", inUsa)).toEqual({
      type: "identifier",
      kind: "reporter",
      value: "163 U.S. 537",
    });
    expect(parseDecisionQuery("87 a. 2d 862", inUsa)).toEqual({
      type: "identifier",
      kind: "reporter",
      value: "87 A.2d 862",
    });
  });

  test("a pin does not change which decision the entry names", () => {
    for (const entry of [
      "347 U.S. 483, 495",
      "347 U. S. 483, at 494-495",
      "347 U.S. 483 at 495",
      "347 U.S. 483, 495, 497",
    ]) {
      expect(parseDecisionQuery(entry, inUsa)).toEqual(
        parseDecisionQuery("347 U.S. 483", inUsa),
      );
    }
  });

  test("elsewhere, and unscoped, a reporter-shaped entry reads as it always did", () => {
    for (const entry of ["347 U.S. 483", "10 S. Ct. 3", "347 U.S. 483, 495"]) {
      for (const options of [
        {},
        { reporters: decisionReporterGrammarForJurisdiction("CZE") },
        { grammar: DECISION_DOCKET_GRAMMARS.CZE, reporters: null },
        {
          grammar: DECISION_DOCKET_GRAMMARS.POL,
          reporters: decisionReporterGrammarForJurisdiction("POL"),
        },
      ]) {
        expect(parseDecisionQuery(entry, options)).toEqual({
          type: "text",
          text: entry,
        });
      }
    }
  });

  test("a statute, a short form, a shared spelling and an unknown reporter are not citations of a decision", () => {
    for (const text of [
      "28 U.S.C. § 1253",
      "42 U.S.C. 1983",
      "347 U.S., at 495",
      "1 Wall. 1",
      "12 Xyz. 34",
    ]) {
      expect(parseDecisionQuery(text, inUsa)).toEqual({ type: "text", text });
    }
  });

  test("no docket the corpus's grammars read is taken for a reporter citation", async () => {
    await assertProperty(
      "no docket the corpus's grammars read is taken for a reporter citation",
      fc.property(
        fc.constantFrom(...canonicalDockets).chain(spellingOf),
        (entry) => {
          expect(parseDecisionQuery(entry, inUsa)).not.toMatchObject({
            kind: "reporter",
          });
        },
      ),
      {},
    );
  });
});

const reporterRef = (value: string) =>
  ({
    type: "identifier",
    kind: "reporter",
    value,
  }) as const;

const hit = (caseNumber: string, ecli: string | null = null) => ({
  caseNumber,
  ecli,
});

describe("the hits that are the named decision", () => {
  test("the Court of Justice's short ECLI names the decision its full ECLI names", () => {
    for (const entry of ["EU:C:2013:791", "eu:c:2013:791", " EU:C:2013:791 "]) {
      const intent = identityOf(entry);
      expect(intent.kind).toBe("ecli");
      expect(
        exactDecisionMatches(intent, [
          hit("C-159/12", "ECLI:EU:C:2013:791"),
          hit("C-159/12", "ECLI:EU:C:2013:529"),
        ]),
      ).toEqual([hit("C-159/12", "ECLI:EU:C:2013:791")]);
    }
    expect(
      parseDecisionQuery("viz rozsudek Venturini, EU:C:2013:791"),
    ).toMatchObject({ type: "identifier", kind: "ecli" });
    // Not every colon-joined token is one: a time or a ratio stays text.
    expect(parseDecisionQuery("EU:X:2013:791")).toEqual({
      type: "text",
      text: "EU:X:2013:791",
    });
  });

  test("the Court of Human Rights' short ECLI names the decision its full ECLI names", () => {
    const zubac = hit("40160/12", "ECLI:CE:ECHR:2018:0405JUD004016012");
    const chamber = hit("40160/12", "ECLI:CE:ECHR:2016:1011JUD004016012");
    const intent = identityOf("CE:ECHR:2018:0405JUD004016012");
    expect(intent.kind).toBe("ecli");
    expect(exactDecisionMatches(intent, [zubac, chamber])).toEqual([zubac]);
  });

  test("an EU number without its court letter names every case it can be", () => {
    const eu = DECISION_DOCKET_GRAMMARS.EU;
    const stored = [
      hit("C-905/86", "ECLI:EU:C:1988:901"),
      hit("905/86", "ECLI:EU:C:1988:901"),
      hit("C-905/87", "ECLI:EU:C:1988:907"),
      hit("C-812/95", "ECLI:EU:C:1996:905"),
      hit("T-812/95", "ECLI:EU:T:1996:904"),
      hit("C-812/96", "ECLI:EU:C:1997:906"),
    ];
    const casesOf = (entry: string) =>
      exactDecisionMatches(identityOf(entry, eu), stored).map(
        ({ caseNumber }) => caseNumber,
      );
    // Numbered before 1989: bare and `C-` spellings are one case, found under
    // both, whichever is asked for.
    for (const entry of ["905/86", "C-905/86", "Case 905/86", "věc 905/86"]) {
      expect(casesOf(entry), entry).toEqual(["C-905/86", "905/86"]);
    }
    // From 1989 the bare number names each court's case of that number.
    expect(casesOf("812/95")).toEqual(["C-812/95", "T-812/95"]);
    // A letter names its own court's case only.
    expect(casesOf("C-812/95")).toEqual(["C-812/95"]);
    expect(casesOf("T-812/95")).toEqual(["T-812/95"]);
    // Another spelling is the EU's key only: another jurisdiction's row
    // under it is another case.
    const elsewhere = { ...hit("905/86"), country: "POL" };
    const inEu = { ...hit("905/86"), country: "EU" };
    expect(
      exactDecisionMatches(identityOf("C-905/86", eu), [elsewhere, inEu]),
    ).toEqual([inEu]);
    // A bare number is never read outside the EU scope.
    expect(parseDecisionQuery("905/86")).not.toMatchObject({ kind: "docket" });
    // The cases a bare number from 1989 names are offered, even one alone:
    // the one held may be another court's case than the one meant.
    const generalCourtOnly = [hit("T-812/95", "ECLI:EU:T:1996:904")];
    expect(
      resolveDecisionIdentity(identityOf("812/95", eu), generalCourtOnly, {
        exactIdentityRead: "complete",
      }),
    ).toEqual({
      status: "ambiguous",
      candidates: generalCourtOnly,
      reason: "court_unnamed",
    });
    expect(
      resolveDecisionIdentity(identityOf("T-812/95", eu), generalCourtOnly, {
        exactIdentityRead: "complete",
      }),
    ).toMatchObject({ status: "unique" });
    // Numbered before 1989, the number names its court: one case, resolved.
    const courtOfJustice = [hit("905/86", "ECLI:EU:C:1988:901")];
    expect(
      resolveDecisionIdentity(identityOf("C-905/86", eu), courtOfJustice, {
        exactIdentityRead: "complete",
      }),
    ).toMatchObject({ status: "unique" });
  });

  test("spacing, case, dash style and the sheet number do not change identity", async () => {
    await assertProperty(
      "spacing, case, dash style and the sheet number do not change identity",
      fc.property(
        fc
          .constantFrom(...canonicalDockets)
          .chain((docket) => fc.tuple(fc.constant(docket), spellingOf(docket))),
        ([stored, typed]) => {
          const hits = [hit(stored), hit("99 Cdo 1/2000")];
          expect(exactDecisionMatches(identityOf(typed), hits)).toEqual([
            hit(stored),
          ]);
        },
      ),
      {},
    );
    expect(
      exactDecisionMatches(identityOf("21 Cdo 470/2017-28"), [
        hit("21 Cdo 470/2017"),
      ]),
    ).toHaveLength(1);
  });

  test("an ECLI names its decision in any letter case", async () => {
    await assertProperty(
      "an ECLI names its decision in any letter case",
      fc.property(
        fc
          .constantFrom(...eclis)
          .chain((ecli) => fc.tuple(fc.constant(ecli), recasedOf(ecli))),
        ([stored, typed]) => {
          const named = hit("1 As 1/2000", stored);
          expect(
            exactDecisionMatches(identityOf(typed), [
              named,
              hit("2 As 2/2000", "ECLI:CZ:NSS:2000:2.AS.2.2000.1"),
            ]),
          ).toEqual([named]);
        },
      ),
      {},
    );
  });

  test("a stored reference keeps the decision the lookup read in the other year form", () => {
    const reference = storedDecisionReferenceIntent("NAD 224/14");
    expect(
      exactDecisionMatches(reference, [
        hit("NAD 224/2014"),
        hit("NAD 224/2015"),
        hit("NAD 224/15"),
      ]),
    ).toEqual([hit("NAD 224/2014")]);
    expect(
      exactDecisionMatches(storedDecisionReferenceIntent("NAD 224/2014"), [
        hit("nad 224 / 14"),
      ]),
    ).toEqual([hit("nad 224 / 14")]);
  });

  test("structural separators keep otherwise similar dockets distinct", () => {
    expect(
      exactDecisionMatches(identityOf("G 1/2099"), [
        hit("G 1/2099"),
        hit("G/1/2099"),
      ]),
    ).toEqual([hit("G 1/2099")]);
  });

  test("under its own scope a United States docket number is identity, not a sheet", () => {
    const usa = (entry: string) =>
      identityOf(entry, DECISION_DOCKET_GRAMMARS.USA);
    const hits = [hit("21-123"), hit("21-456")];
    expect(exactDecisionMatches(usa("21-123"), hits)).toEqual([hit("21-123")]);
    expect(exactDecisionMatches(usa("No. 21-456"), hits)).toEqual([
      hit("21-456"),
    ]);
    expect(exactDecisionMatches(usa("21-789"), hits)).toEqual([]);
    expect(exactDecisionMatches(usa("10-12"), [hit("10-34")])).toEqual([]);
    expect(
      exactDecisionMatches(usa("No. 5"), [hit("No. 5"), hit("No. 6")]),
    ).toEqual([hit("No. 5")]);
    expect(
      parseDecisionQuery("No. 21-123", {
        grammar: DECISION_DOCKET_GRAMMARS.USA,
      }),
    ).toEqual({
      type: "identifier",
      kind: "docket",
      jurisdiction: "USA",
      value: "No. 21-123",
      // Every digit is the docket's own: no sheet is read off it.
      family: "No. 21-123",
      selector: { kind: "none" },
    });
    expect(
      parseDecisionQuery("2079", { grammar: DECISION_DOCKET_GRAMMARS.USA }),
    ).toEqual({ type: "text", text: "2079" });
  });

  test.each([
    "bankruptcy 13",
    "civil action 1983",
    "November-5",
    "b747",
    "b747-8",
    "PA28-181",
    "r134a",
    "B782431",
  ])("the USA scope keeps prose %j as text", (text) => {
    expect(
      parseDecisionQuery(text, { grammar: DECISION_DOCKET_GRAMMARS.USA }),
    ).toEqual({
      type: "text",
      text,
    });
  });

  test.each([
    "No. B782431",
    "Case No. C86-4217",
    "P84-637-915",
    "no.21‑123",
    "No.1",
    "no.8",
  ])("the USA scope reads a state number %j as a docket", (text) => {
    expect(
      parseDecisionQuery(text, { grammar: DECISION_DOCKET_GRAMMARS.USA }),
    ).toMatchObject({
      type: "identifier",
      kind: "docket",
      jurisdiction: "USA",
    });
  });

  test("a consolidated US docket list is not a whole-entry identity", () => {
    const options = { grammar: DECISION_DOCKET_GRAMMARS.USA };
    expect(
      isWholeEntryIdentifier(parseDecisionQuery("No. 21-123,21-456", options)),
    ).toBe(false);
    expect(
      isWholeEntryIdentifier(parseDecisionQuery("No. 6,783", options)),
    ).toBe(true);
  });

  test("an unmatched US part keeps its docket family candidate", () => {
    const identity = identityOf(
      "No. 21-123 - II.",
      DECISION_DOCKET_GRAMMARS.USA,
    );
    const decision = { ...hit("No. 21-123"), country: "USA" };
    expect(resolveDecisionIdentity(identity, [decision])).toEqual({
      status: "ambiguous",
      reason: "selector_unmatched",
      candidates: [decision],
    });
  });

  test("a stored US reporter reference matches its punctuation variant", () => {
    const decision = { ...hit("410 US 113"), country: "USA" };
    expect(
      exactDecisionMatches(storedDecisionReferenceIntent("410 U.S. 113"), [
        decision,
      ]),
    ).toEqual([decision]);
  });

  test("an unlabelled stored reference uses the hit's individual country", () => {
    const decision = { ...hit("Tax Ct. Nos. 74-8632"), country: "USA" };
    expect(
      exactDecisionMatches(storedDecisionReferenceIntent("74-8632"), [
        { ...decision, country: "CZE" },
        decision,
      ]),
    ).toEqual([decision]);
  });

  test("a stored US reference compares punctuation as it always has", () => {
    const decision = { ...hit("No. 74-82651"), country: "USA" };
    expect(
      exactDecisionMatches(storedDecisionReferenceIntent("74.82651"), [
        decision,
      ]),
    ).toEqual([decision]);
  });

  test("a CNJ number without a slash is read within prose", () => {
    const text = "consulte 751-20.2099.5.08.0017 neste processo";
    expect(
      parseDecisionQuery(text, { grammar: DECISION_DOCKET_GRAMMARS.BRA }),
    ).toEqual({
      type: "identifier",
      kind: "docket",
      jurisdiction: "BRA",
      value: "0000751-20.2099.5.08.0017",
      family: "0000751-20.2099.5.08.0017",
      selector: { kind: "none" },
      embeddedIn: text,
    });
  });

  test("a Brazilian citation as the citation formatter writes it reads as its docket", () => {
    const brazil = { grammar: DECISION_DOCKET_GRAMMARS.BRA } as const;
    for (const entry of [
      "STF, RE 99234567 AgR, j. 03/02/2020",
      "TST, RR - 751-20.2099.5.08.0017",
    ]) {
      expect(parseDecisionQuery(entry, brazil)).toMatchObject({
        type: "identifier",
        kind: "docket",
        jurisdiction: "BRA",
      });
    }
  });

  test("unscoped, those forms read as text, as they did before any scope declared them", () => {
    for (const text of ["10-12", "No. 5", "20A87", "No. 8, Orig."]) {
      expect(parseDecisionQuery(text)).toEqual({ type: "text", text });
    }
  });

  test("a Polish division split across tokens keeps the same identity", () => {
    expect(
      exactDecisionMatches(identityOf("III AUa 999999/99"), [
        hit("III A Ua 999999/99"),
      ]),
    ).toHaveLength(1);
  });

  test("the same docket at two courts is two matches, never one", () => {
    const hits = [
      { caseNumber: "65 A 3/2025", court: "Krajský soud v Brně", ecli: null },
      {
        caseNumber: "65 A 3/2025",
        court: "Krajský soud v Ostravě",
        ecli: null,
      },
      { caseNumber: "65 A 4/2025", court: "Krajský soud v Brně", ecli: null },
    ];
    expect(exactDecisionMatches(identityOf("65 A 3/2025"), hits)).toHaveLength(
      2,
    );
  });

  test("a publisher's parallel case number matches too", () => {
    const hits = [
      {
        caseNumber: "III AKa 198/23",
        ecli: null,
        identifiers: [
          { type: "case-number", value: "III AKa 198/23" },
          { type: "case-number", value: "III AKz 12/23" },
        ],
      },
    ];
    expect(
      exactDecisionMatches(identityOf("III AKz 12/23"), hits),
    ).toHaveLength(1);
    expect(exactDecisionMatches(identityOf("III AKz 13/23"), hits)).toEqual([]);
  });

  test("an ECLI matches the hit that carries it", () => {
    const hits = [
      hit("22 Cdo 2653/2012", "ECLI:CZ:NS:2014:22.CDO.2653.2012.1"),
    ];
    expect(
      exactDecisionMatches(
        identityOf("ecli:cz:ns:2014:22.cdo.2653.2012.1"),
        hits,
      ),
    ).toHaveLength(1);
    expect(
      exactDecisionMatches(identityOf("ECLI:CZ:NS:2014:99.CDO.1.2000.1"), hits),
    ).toEqual([]);
  });

  describe("typed citations", () => {
    const brown = {
      caseNumber: "1",
      ecli: null,
      identifiers: [
        { type: "case-number", value: "1" },
        { type: "reporter-citation", value: "347 U. S. 483" },
        { type: "reporter-citation", value: "98 Law. Ed. 873" },
      ],
    };
    const reporters = decisionReporterGrammarForJurisdiction("USA");
    const other = {
      caseNumber: "347",
      ecli: null,
      identifiers: [{ type: "reporter-citation", value: "347 U.S. 484" }],
    };

    test("a reporter citation matches its parallel spellings, not a neighbouring page", () => {
      expect(
        exactDecisionMatches(reporterRef("347 U.S. 483"), [brown, other], {
          reporters,
        }),
      ).toEqual([brown]);
      // A variant abbreviation is the same reporter only through the grammar.
      expect(
        exactDecisionMatches(reporterRef("98 L. Ed. 873"), [brown, other], {
          reporters,
        }),
      ).toEqual([brown]);
      expect(
        exactDecisionMatches(reporterRef("98 L. Ed. 873"), [brown, other]),
      ).toEqual([]);
      expect(
        exactDecisionMatches(reporterRef("347 U.S. 485"), [brown], {
          reporters,
        }),
      ).toEqual([]);
    });

    test("a typed reference matches only an identifier of its own type", () => {
      const docketOnly = {
        caseNumber: "347 U.S. 483",
        ecli: null,
        identifiers: [{ type: "case-number", value: "347 U.S. 483" }],
      };
      expect(
        exactDecisionMatches(reporterRef("347 U.S. 483"), [docketOnly]),
      ).toEqual([]);

      const neutral = {
        caseNumber: "1",
        ecli: null,
        identifiers: [{ type: "neutral-citation", value: "[2020] UKSC 1" }],
      };
      expect(
        exactDecisionMatches(
          { type: "identifier", kind: "neutral", value: "[2020] uksc 1" },
          [neutral],
        ),
      ).toEqual([neutral]);
      expect(
        exactDecisionMatches(reporterRef("[2020] UKSC 1"), [neutral]),
      ).toEqual([]);
    });
  });
});

type ConstitutionalDocket = {
  ordinal: number;
  senate: string;
  year: string;
};

/**
 * A Constitutional Court docket as Czech and Slovak readers and publishers
 * spell it: the senate's case, the dot, the gap before `ÚS`, its accent, and
 * the join before the number all vary.
 */
const constitutionalSpelling = ({
  ordinal,
  senate,
  year,
}: ConstitutionalDocket) =>
  fc
    .record({
      dot: fc.constantFrom("", "."),
      gap: fc.constantFrom("", " "),
      join: fc.constantFrom("", " ", "/", " / "),
      lower: fc.boolean(),
      mark: fc.constantFrom("ÚS", "US", "ús"),
    })
    .map(
      ({ dot, gap, join, lower, mark }) =>
        `${lower ? senate.toLowerCase() : senate}${dot}${gap}${mark}${join}${ordinal}/${year}`,
    );

const constitutionalPair = fc
  .record({
    ordinal: fc.integer({ min: 1, max: 9999 }),
    senate: fc.constantFrom("I", "II", "III", "IV", "Pl", "PL"),
    year: fc.constantFrom("98", "04", "2019"),
  })
  .chain((docket) =>
    fc.tuple(
      constitutionalSpelling(docket),
      constitutionalSpelling(docket),
      fc.constant(`${docket.senate}. ÚS ${docket.ordinal + 1}/${docket.year}`),
    ),
  );

describe("an entry finds its decision within its own jurisdiction", () => {
  for (const jurisdiction of ["CZE", "SVK"] as const) {
    const grammar = DECISION_DOCKET_GRAMMARS[jurisdiction];
    const accepted = (text: string) => grammar.parse(text) !== null;
    const ordinaryPair = fc
      .constantFrom(...canonicalDockets.filter(accepted))
      .chain((docket) =>
        fc.tuple(
          spellingOf(docket),
          spellingOf(docket),
          fc.constant("99 Cdo 1/2000"),
        ),
      );

    describe(jurisdiction, () => {
      test("every accepted spelling matches itself and every stored spelling of it", async () => {
        await assertProperty(
          "every accepted spelling matches itself and every stored spelling of it",
          fc.property(
            fc.oneof(constitutionalPair, ordinaryPair),
            ([typed, stored, other]) => {
              fc.pre(accepted(typed) && accepted(stored));
              const hits = [hit(typed), hit(stored), hit(other)];
              expect(
                exactDecisionMatches(identityOf(typed, grammar), hits),
                `${typed} ~ ${stored}`,
              ).toEqual([hit(typed), hit(stored)]);
            },
          ),
          {},
        );
      });
    });
  }

  test("a Slovak docket finds spaced, compact, and sheet-suffixed spellings", () => {
    for (const [typed, stored] of [
      ["II.ÚS55/98", "II. ÚS 55/98"],
      ["II. ÚS 55/98", "II.ÚS55/98"],
      ["PL.ÚS3/2019", "PL. ÚS 3/2019"],
      ["II.ÚS/251/04", "II. ÚS 251/04"],
      ["II. ÚS 55/98", "II. ÚS 55/98-1"],
      ["II.ÚS55/98", "II. ÚS 55/98−12"],
      ["II. ÚS 55/98-1", "II.ÚS55/98"],
    ] as const) {
      const identity = identityOf(typed, DECISION_DOCKET_GRAMMARS.SVK);
      expect(exactDecisionMatches(identity, [hit(stored)]), typed).toEqual([
        hit(stored),
      ]);
    }
  });
});
