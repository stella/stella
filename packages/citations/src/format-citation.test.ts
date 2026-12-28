import { describe, expect, test } from "bun:test";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { Temporal } from "@stll/time";

import type {
  ArticleSource,
  BookDetails,
  CitableStatute,
  Cited,
  ContributorName,
  DecisionSource,
  LiteratureSource,
  NotePosition,
  Pinpoint,
} from "./citation-source";
import type { CitationStyleId } from "./citation-style";
import { formatCitation } from "./format-citation";
import type { CitationResult } from "./format-citation";

const person = (given: string, family: string): ContributorName => ({
  type: "person",
  given,
  family,
});

const page = (first: string, last = first) =>
  ({ type: "page", range: { first, last } }) as const;
const paragraph = (first: string, last = first) =>
  ({ type: "paragraph", range: { first, last } }) as const;
const pdfPage = (first: string, last = first) =>
  ({ type: "pdf-page", range: { first, last } }) as const;
const marginalNumber = (first: string, last = first) =>
  ({ type: "marginal-number", range: { first, last } }) as const;
const provision = (label: string) => ({ type: "provision", label }) as const;

const FIRST = { type: "first" } as const satisfies NotePosition;
const LATER = { type: "later", firstNote: 5 } as const satisfies NotePosition;
const nextAfter = (previousPinpoint: Pinpoint | null) =>
  ({
    type: "next",
    firstNote: 5,
    previousPinpoint,
  }) as const satisfies NotePosition;

const htmlOf = (result: CitationResult): string => {
  expect(result.type).toBe("complete");
  return result.type === "complete" ? result.citation.html : "";
};

const note = (
  style: CitationStyleId,
  cited: Cited,
  position: NotePosition = FIRST,
): string =>
  htmlOf(
    formatCitation({
      ...cited,
      style,
      form: { type: "footnote", note: position },
    }),
  );

const entry = (style: CitationStyleId, source: LiteratureSource): string =>
  htmlOf(
    formatCitation({
      type: "literature",
      source,
      pinpoint: null,
      style,
      form: { type: "bibliography" },
    }),
  );

const BOOK = {
  title: "The Invented Contract",
  shortTitle: null,
  editors: [],
  edition: { type: "number", number: 2 },
  volume: null,
  publisher: "Sample Press",
  place: "London",
  year: 2022,
  language: "en",
} as const satisfies BookDetails;

const AUTHORED = {
  ...BOOK,
  type: "book",
  authors: [person("Jane Q.", "Specimen"), person("Paul", "Template")],
} as const satisfies LiteratureSource;

const COMMENTARY = {
  type: "commentary",
  authors: [person("Klára", "Zkušební")],
  provision: "§ 2913",
  book: {
    ...BOOK,
    title: "Občanský zákoník. Komentář",
    shortTitle: "Občanský zákoník",
    editors: [person("Pavel", "Vzorný"), person("Dana", "Příkladová")],
    publisher: "Vymyšlené nakladatelství",
    place: "Praha",
    year: 2023,
    language: "cs",
  },
} as const satisfies LiteratureSource;

const ARTICLE = {
  type: "article",
  authors: [person("Paula", "Placeholder")],
  title: "Theory and Values",
  shortTitle: null,
  journal: "Review of Invented Law",
  journalAbbreviation: "Rev. Invented L.",
  volume: "72",
  issue: null,
  year: 2009,
  pages: { first: "554", last: "580" },
  language: "en",
} as const satisfies ArticleSource;

const literature = (
  source: LiteratureSource,
  pinpoint: Extract<Cited, { type: "literature" }>["pinpoint"] = null,
): Cited => ({ type: "literature", source, pinpoint });

const SILENT = {
  decisionDate: null,
  decisionType: null,
  ecli: null,
  formation: null,
  name: null,
  shortName: null,
} as const satisfies Partial<DecisionSource>;

const decision = (
  source: DecisionSource,
  pinpoint: Extract<Cited, { type: "decision" }>["pinpoint"] = null,
): Cited => ({ type: "decision", source, pinpoint });

const statute = (
  source: Partial<CitableStatute> & Pick<CitableStatute, "country" | "title">,
  label: string,
): Cited => ({
  type: "statute",
  source: {
    eli: "",
    kind: null,
    number: null,
    gazette: null,
    asOf: null,
    ...source,
  },
  pinpoint: provision(label),
});

const CZECH_ACT = {
  country: "CZE",
  title: "občanský zákoník",
  number: "89/2012 Sb.",
  kind: "act",
} as const satisfies Partial<CitableStatute>;

describe("Czech style, ISO 690 as law faculties print it", () => {
  const book = {
    ...AUTHORED,
    edition: { type: "number", number: 5 },
    language: "cs",
    place: "Praha",
  } as const satisfies LiteratureSource;

  test("a book names its edition in the footnote", () => {
    expect(note("cz", literature(book, page("120")))).toBe(
      "SPECIMEN, J. Q., TEMPLATE, P. <i>The Invented Contract</i>. 5. vyd. Praha: Sample Press, 2022, s. 120",
    );
  });

  test("an edition is named in the language of the book", () => {
    expect(entry("cz", AUTHORED)).toBe(
      "SPECIMEN, J. Q., TEMPLATE, P. <i>The Invented Contract</i>. 2nd edition. London: Sample Press, 2022.",
    );
  });

  test("a commentary passage names its author, provision and number", () => {
    expect(note("cz", literature(COMMENTARY, marginalNumber("45")))).toBe(
      "ZKUŠEBNÍ, K. § 2913. In: VZORNÝ, P., PŘÍKLADOVÁ, D. (eds.). <i>Občanský zákoník. Komentář</i>. 2. vyd. Praha: Vymyšlené nakladatelství, 2023, marg. č. 45",
    );
  });

  test("the next note leans on this one, a later note names the work", () => {
    const cited = literature(COMMENTARY, marginalNumber("46"));
    expect(note("cz", cited, nextAfter(marginalNumber("45")))).toBe(
      "Tamtéž, marg. č. 46",
    );
    expect(note("cz", cited, nextAfter(marginalNumber("46")))).toBe("Tamtéž");
    expect(note("cz", cited, LATER)).toBe(
      "ZKUŠEBNÍ, § 2913. In: <i>Občanský zákoník</i>, marg. č. 46",
    );
  });

  test("a decision and an act", () => {
    const ruling = {
      ...SILENT,
      caseNumber: "33 Cdo 4272/2009",
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      country: "CZE",
      court: "Nejvyšší soud",
      decisionDate: Temporal.PlainDate.from("2010-10-20"),
      decisionType: "usnesení",
    } as const satisfies DecisionSource;
    expect(note("cz", decision(ruling))).toBe(
      "Usnesení Nejvyššího soudu ze dne 20. 10. 2010, sp. zn. 33 Cdo 4272/2009",
    );
    expect(note("cz", decision(ruling, paragraph("5")), LATER)).toBe(
      "Usnesení Nejvyššího soudu sp. zn. 33 Cdo 4272/2009, bod 5",
    );
    expect(
      note(
        "cz",
        statute(
          { ...CZECH_ACT, asOf: Temporal.PlainDate.from("2026-01-01") },
          "§ 2913 odst. 1",
        ),
      ),
    ).toBe(
      "§ 2913 odst. 1 zákona č. 89/2012 Sb., občanský zákoník, ve znění účinném k 1. 1. 2026",
    );
  });
});

describe("OSCOLA, 5th edition", () => {
  test("3.2.1 and 1.7: a book in a note and in a bibliography", () => {
    expect(note("oscola", literature(AUTHORED, page("125", "126")))).toBe(
      "Jane Q Specimen and Paul Template, <i>The Invented Contract</i> (2nd edn, Sample Press 2022) 125–26",
    );
    expect(entry("oscola", AUTHORED)).toBe(
      "Specimen JQ and Template P, <i>The Invented Contract</i> (2nd edn, Sample Press 2022)",
    );
  });

  test("1.2.1: a later note gives the surname and the first note", () => {
    const cited = literature(AUTHORED, page("110"));
    const written = "Specimen and Template (n 5) 110";
    expect(note("oscola", cited, LATER)).toBe(written);
    expect(note("oscola", cited, nextAfter(page("110")))).toBe(written);
  });

  test("3.2.4: a contribution to an edited book", () => {
    expect(note("oscola", literature(COMMENTARY, marginalNumber("45")))).toBe(
      "Klára Zkušební, ‘§ 2913’ in Pavel Vzorný and Dana Příkladová (eds), <i>Občanský zákoník. Komentář</i> (2nd edn, Vymyšlené nakladatelství 2023) para 45",
    );
  });

  test("3.3: round brackets beside a volume, square ones without", () => {
    expect(note("oscola", literature(ARTICLE, page("560")))).toBe(
      "Paula Placeholder, ‘Theory and Values’ (2009) 72 Rev Invented L 554, 560",
    );
    expect(note("oscola", literature({ ...ARTICLE, volume: null }))).toBe(
      "Paula Placeholder, ‘Theory and Values’ [2009] Rev Invented L 554",
    );
  });

  test("2.1.6, 2.1.5, 4.4.2 and 4.4.4: decisions", () => {
    expect(
      note(
        "oscola",
        decision(
          {
            ...SILENT,
            caseNumber: "[2006] EWHC 407 (QB)",
            caseNumberType: DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION,
            country: "GBR",
            court: "EWHC (QB)",
            name: "Bunt v Tilley",
          },
          paragraph("1", "37"),
        ),
      ),
    ).toBe("<i>Bunt v Tilley</i> [2006] EWHC 407 (QB) [1]–[37]");
    expect(
      note(
        "oscola",
        decision({
          ...SILENT,
          caseNumber: "[1932] AC 562",
          caseNumberType: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
          country: "GBR",
          court: "House of Lords",
          name: "Donoghue v Stevenson",
        }),
      ),
    ).toBe("<i>Donoghue v Stevenson</i> [1932] AC 562 (HL)");
    expect(
      note(
        "oscola",
        decision(
          {
            ...SILENT,
            caseNumber: "C-403/03",
            caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            country: "EU",
            court: "Court of Justice",
            ecli: "ECLI:EU:C:2005:446",
            name: "Schempp v Finanzamt",
          },
          paragraph("19"),
        ),
      ),
    ).toBe("Case C-403/03 <i>Schempp v Finanzamt</i> EU:C:2005:446 [19]");
    expect(
      note(
        "oscola",
        decision({
          ...SILENT,
          caseNumber: "31443/96",
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          country: "COE",
          court: "European Court of Human Rights",
          decisionDate: Temporal.PlainDate.from("2004-06-22"),
          decisionType: "judgment",
          formation: "grand-chamber",
          name: "Broniowski v Poland",
        }),
      ),
    ).toBe(
      "<i>Broniowski v Poland</i> (Judgment) [GC] ECtHR App No 31443/96 (22 June 2004)",
    );
  });

  test("2.4.2: an act and its section, repeated in full", () => {
    const act = statute(
      { country: "GBR", title: "Human Rights Act 1998" },
      "s 15(1)(b)",
    );
    expect(note("oscola", act)).toBe("Human Rights Act 1998, s 15(1)(b)");
    expect(note("oscola", act, LATER)).toBe(
      "Human Rights Act 1998, s 15(1)(b)",
    );
  });
});

describe("The Indigo Book, 2nd edition", () => {
  const reported = {
    ...SILENT,
    caseNumber: "427 U.S. 445",
    caseNumberType: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    country: "USA",
    court: "Supreme Court of the United States",
    decisionDate: Temporal.PlainDate.from("1976-06-28"),
    name: "Fitzpatrick v. Bitzer",
  } as const satisfies DecisionSource;

  test("R11 and R12: a reported case names its court unless its reporter does", () => {
    expect(note("us-indigo", decision(reported, page("452")))).toBe(
      "<i>Fitzpatrick v. Bitzer</i>, 427 U.S. 445, 452 (1976)",
    );
    expect(
      note(
        "us-indigo",
        decision({
          ...reported,
          caseNumber: "296 F.3d 894",
          court: "Court of Appeals for the Ninth Circuit",
          decisionDate: Temporal.PlainDate.from("2002-07-24"),
          name: "Mattel, Inc. v. MCA Records, Inc.",
        }),
      ),
    ).toBe(
      "<i>Mattel, Inc. v. MCA Recs., Inc.</i>, 296 F.3d 894 (9th Cir. 2002)",
    );
  });

  test("R15: Id. at another page, alone at the same one, never without one", () => {
    const at453 = decision(reported, page("453"));
    expect(note("us-indigo", at453, nextAfter(page("452")))).toBe(
      "<i>Id.</i> at 453",
    );
    expect(note("us-indigo", at453, nextAfter(page("453")))).toBe("<i>Id.</i>");
    expect(note("us-indigo", decision(reported), nextAfter(page("453")))).toBe(
      "<i>Fitzpatrick</i>, 427 U.S. 445",
    );
    expect(note("us-indigo", at453, LATER)).toBe(
      "<i>Fitzpatrick</i>, 427 U.S. at 453",
    );
  });

  test("R15.2.3: a government gives way to the other party", () => {
    const against = {
      ...reported,
      caseNumber: "548 F.3d 571",
      name: "United States v. Carmel",
    };
    expect(note("us-indigo", decision(against, page("573")), LATER)).toBe(
      "<i>Carmel</i>, 548 F.3d at 573",
    );
  });

  test("R16: a code section", () => {
    const section = (label: string) =>
      statute({ country: "USA", title: "", number: "17 U.S.C." }, label);
    expect(note("us-indigo", section("§ 107"))).toBe("17 U.S.C. § 107");
    expect(
      note("us-indigo", section("§ 106"), nextAfter(provision("§ 107"))),
    ).toBe("<i>Id.</i> § 106");
  });

  test("R16.1.5: an unofficial code names its publisher, a year only if known", () => {
    const annotated = (number: string, asOf: CitableStatute["asOf"] = null) =>
      statute({ country: "USA", title: "", number, asOf }, "§ 572");
    expect(note("us-indigo", annotated("5 U.S.C.A."))).toBe(
      "5 U.S.C.A. § 572 (West)",
    );
    expect(
      note(
        "us-indigo",
        annotated("5 U.S.C.S.", Temporal.PlainDate.from("2021-07-22")),
      ),
    ).toBe("5 U.S.C.S. § 572 (LexisNexis 2021)");
  });

  test("R23.4: a constitution is cited in full unless the provision repeats", () => {
    const amendment = (label: string) =>
      statute({ country: "USA", title: "", number: "U.S. Const." }, label);
    const after = nextAfter(provision("amend. XIII, § 1"));
    expect(note("us-indigo", amendment("amend. XIII, § 2"), after)).toBe(
      "U.S. Const. amend. XIII, § 2",
    );
    expect(note("us-indigo", amendment("amend. XIII, § 1"), after)).toBe(
      "<i>Id.</i>",
    );
  });

  test("R28 and R6.2.3: a book", () => {
    const cited = literature(AUTHORED, page("1240", "1241"));
    expect(note("us-indigo", cited)).toBe(
      "Jane Q. Specimen &amp; Paul Template, <i>The Invented Contract</i> 1240-41 (2d ed. 2022)",
    );
    expect(note("us-indigo", cited, LATER)).toBe(
      "Specimen &amp; Template, <i>supra</i> note 5, at 1240-41",
    );
  });

  test("R28.2.5: editors stand in the parenthetical", () => {
    expect(
      note("us-indigo", literature(COMMENTARY, marginalNumber("45"))),
    ).toBe(
      "Klára Zkušební, <i>§ 2913</i>, in <i>Občanský zákoník. Komentář</i> ¶ 45 (Pavel Vzorný &amp; Dana Příkladová eds., 2d ed. 2023)",
    );
  });

  test("R5.1.1: a title ending in a number keeps the page apart", () => {
    expect(
      note(
        "us-indigo",
        literature({ ...AUTHORED, title: "Contracts 2020" }, page("12")),
      ),
    ).toContain("<i>Contracts 2020</i>, at 12 (");
  });

  test("R30.1.1: an article", () => {
    expect(note("us-indigo", literature(ARTICLE, page("560")))).toBe(
      "Paula Placeholder, <i>Theory and Values</i>, 72 Rev. Invented L. 554, 560 (2009)",
    );
  });

  test("the guide has no bibliography", () => {
    expect(
      formatCitation({
        type: "literature",
        source: AUTHORED,
        pinpoint: null,
        style: "us-indigo",
        form: { type: "bibliography" },
      }),
    ).toEqual({ type: "no-form", reason: "style-has-no-bibliography" });
  });
});

describe("EU Interinstitutional Style Guide", () => {
  const judgment = {
    ...SILENT,
    caseNumber: "C-178/03",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    country: "EU",
    court: "Court of Justice",
    decisionDate: Temporal.PlainDate.from("2006-01-10"),
    decisionType: "judgment",
    ecli: "ECLI:EU:C:2006:4",
    name: "Commission v Parliament and Council",
  } as const satisfies DecisionSource;

  test("5.9.3: the guide's own example of a footnote", () => {
    expect(note("eu", decision(judgment, paragraph("60", "65")))).toBe(
      "Judgment of the Court of Justice of 10 January 2006, <i>Commission</i> v <i>Parliament and Council</i>, C-178/03, ECLI:EU:C:2006:4, paragraphs 60 to 65",
    );
  });

  test("5.9.4: a complete work and a contribution", () => {
    expect(entry("eu", AUTHORED)).toBe(
      "Specimen, J. Q. and Template, P., <i>The Invented Contract</i>, 2nd edition, Sample Press, London, 2022.",
    );
    expect(note("eu", literature(ARTICLE, page("560", "562")))).toBe(
      "Placeholder, P., ‘Theory and Values’, <i>Review of Invented Law</i>, Vol. 72, 2009, pp. 560–562",
    );
  });
});

describe("the EU guide in the language of the work", () => {
  const book = { ...AUTHORED, edition: { type: "number", number: 4 } } as const;

  test.each([
    ["cs", "Specimen, J. Q. a Template, P.", "4. vydání", "s. 7", "s. 7–9"],
    ["sk", "Specimen, J. Q. a Template, P.", "4. vyd.", "s. 7", "s. 7 – 9"],
    ["de", "Specimen, J. Q. und Template, P.", "4. Ausgabe", "S. 7", "S. 7-9"],
    [
      "en",
      "Specimen, J. Q. and Template, P.",
      "4th edition",
      "p. 7",
      "pp. 7–9",
    ],
    ["es", "Specimen, J. Q., y Template, P.", "4.ª ed.", "p. 7", "pp. 7-9"],
    ["et", "Specimen, J. Q. ja Template, P.", "4. väljaanne", "lk 7", "lk 7–9"],
    ["fr", "Specimen, J. Q., et Template, P.", "4e édition", "p. 7", "p. 7-9"],
    ["hu", "Specimen, J. Q. és Template, P.", "4. kiadás", "7. o.", "7–9. o."],
    [
      "it",
      "Specimen, J. Q. e Template, P.",
      "quarta edizione",
      "pag. 7",
      "pagg. 7-9",
    ],
    [
      "lt",
      "Specimen, J. Q., ir Template, P.",
      "4-asis leidimas",
      "p. 7",
      "p. 7–9",
    ],
    [
      "lv",
      "Specimen, J. Q. un Template, P.",
      "4. izdevums",
      "7. lpp.",
      "7.–9. lpp.",
    ],
    ["pl", "Specimen, J. Q. i Template, P.", "wyd. 4", "s. 7", "s. 7–9"],
    [
      "pt-BR",
      "Specimen, J. Q. e Template, P.",
      "4.ª edição",
      "p. 7",
      "pp. 7-9",
    ],
    // The guide has no edition in these: its English words stand.
    [
      "ar",
      "Specimen, J. Q. and Template, P.",
      "4th edition",
      "p. 7",
      "pp. 7–9",
    ],
    [
      "la",
      "Specimen, J. Q. and Template, P.",
      "4th edition",
      "p. 7",
      "pp. 7–9",
    ],
    [
      null,
      "Specimen, J. Q. and Template, P.",
      "4th edition",
      "p. 7",
      "pp. 7–9",
    ],
  ])("%s", (language, names, edition, one, several) => {
    const written = (place: string) =>
      `${names}, <i>The Invented Contract</i>, ${edition}, Sample Press, London, 2022, ${place}`;
    const source = { ...book, language };
    expect(note("eu", literature(source, page("7")))).toBe(written(one));
    expect(note("eu", literature(source, page("7", "9")))).toBe(
      written(several),
    );
  });

  test("a passage of a Czech commentary", () => {
    expect(note("eu", literature(COMMENTARY, marginalNumber("45")))).toBe(
      "Zkušební, K., „§ 2913“, in: Vzorný, P. a Příkladová, D. (eds.), <i>Občanský zákoník. Komentář</i>, 2. vydání, Vymyšlené nakladatelství, Praha, 2023, bod 45",
    );
    expect(note("eu", literature(COMMENTARY), LATER)).toBe(
      "Zkušební, „§ 2913“, in: <i>Občanský zákoník</i>",
    );
  });

  test("a Slovak article names its volume and issue", () => {
    const article = { ...ARTICLE, issue: "3", language: "sk", volume: "34" };
    expect(note("eu", literature(article))).toContain(", roč. 34, č. 3, 2009");
  });
});

describe("a detail the source does not state", () => {
  test("is named beside the citation instead of passing unsaid", () => {
    const result = formatCitation({
      type: "literature",
      source: {
        ...AUTHORED,
        authors: [{ type: "display-name", name: "Jane Specimen" }],
        place: null,
        publisher: null,
      },
      pinpoint: null,
      style: "cz",
      form: { type: "footnote", note: FIRST },
    });
    expect(result).toMatchObject({
      type: "incomplete",
      missing: ["author-surname", "place", "publisher"],
    });
  });

  test("a commentary passage without its author is not complete", () => {
    for (const style of ["cz", "eu", "oscola", "us-indigo"] as const) {
      expect(
        formatCitation({
          ...literature({ ...COMMENTARY, authors: [] }),
          style,
          form: { type: "footnote", note: FIRST },
        }),
      ).toMatchObject({ type: "incomplete", missing: ["passage-author"] });
    }
  });
});

describe("a required detail left out makes the citation incomplete", () => {
  const eu = {
    ...SILENT,
    caseNumber: "C-6/90 and C-9/90",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    country: "EU",
    court: "Court of Justice",
    decisionDate: Temporal.PlainDate.from("1991-11-19"),
    decisionType: "judgment",
    ecli: "ECLI:EU:C:1991:428",
    name: "Francovich v. Italy",
  } as const satisfies DecisionSource;
  const missing = (
    style: CitationStyleId,
    cited: Cited,
    position: NotePosition = FIRST,
  ) => {
    const result = formatCitation({
      ...cited,
      style,
      form: { type: "footnote", note: position },
    });
    return result.type === "incomplete" ? result.missing : result.type;
  };

  test("an article without its first page", () => {
    expect(missing("oscola", literature({ ...ARTICLE, pages: null }))).toEqual([
      "first-page",
    ]);
  });

  test("a decision without its kind or its name", () => {
    const untyped = decision({ ...eu, decisionType: null });
    const unnamed = decision({ ...eu, name: null });
    expect(missing("eu", untyped)).toEqual(["decision-type"]);
    expect(missing("eu", untyped, LATER)).toEqual(["decision-type"]);
    expect(missing("cz", untyped)).toEqual(["decision-type"]);
    expect(missing("oscola", unnamed, LATER)).toEqual(["case-name"]);
  });

  test("a later US note without a name, reported or not", () => {
    const unnamed = {
      ...eu,
      country: "USA",
      court: "Supreme Court of the United States",
      name: null,
    };
    const reported = decision({
      ...unnamed,
      caseNumber: "427 U.S. 445",
      caseNumberType: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    });
    const slip = decision({ ...unnamed, caseNumber: "22-451" });
    expect(missing("us-indigo", reported, LATER)).toEqual(["case-name"]);
    expect(missing("us-indigo", slip, LATER)).toEqual(["case-name"]);
  });

  test("an opinion without its Advocate General", () => {
    const opinion = decision({ ...eu, decisionType: "opinion" });
    expect(missing("eu", opinion)).toEqual(["advocate-general"]);
    expect(missing("oscola", opinion)).toEqual(["advocate-general"]);
  });

  test("a form that goes without the detail stays complete", () => {
    const bare = decision({ ...eu, ecli: null, name: null });
    expect(note("cz", bare)).toBe(
      "Rozsudek Soudního dvora ze dne 19. 11. 1991, spojené věci C-6/90 a C-9/90",
    );
    expect(note("cz", bare, LATER)).toBe(
      "Rozsudek Soudního dvora ve spojených věcech C-6/90 a C-9/90",
    );
  });

  test("EU parties are joined by a bare v", () => {
    expect(note("eu", decision(eu))).toBe(
      "Judgment of the Court of Justice of 19 November 1991, <i>Francovich</i> v <i>Italy</i>, C-6/90 and C-9/90, ECLI:EU:C:1991:428",
    );
  });
});

describe("Indigo Book R12.3.2 and T3: medium-neutral citations", () => {
  const neutral = (
    caseNumber: string,
    court: string,
    decisionDate = "2021-03-10",
  ) =>
    decision(
      {
        ...SILENT,
        caseNumber,
        caseNumberType: DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION,
        country: "USA",
        court,
        decisionDate: Temporal.PlainDate.from(decisionDate),
        name: "Couch v. Durrani",
      },
      paragraph("9"),
    );
  test.each([
    [
      "2021-Ohio-726",
      "Court of Appeals of Ohio",
      undefined,
      "2021-Ohio-726, ¶ 9 (Ct. App.)",
    ],
    [
      "2019-Ohio-2880",
      "Supreme Court of Ohio",
      undefined,
      "2019-Ohio-2880, ¶ 9",
    ],
    ["2019 CO 44", "Supreme Court of Colorado", undefined, "2019 CO 44, ¶ 9"],
    [
      "2011 IL App (1st) 101234",
      "Appellate Court of Illinois",
      undefined,
      "2011 IL App (1st) 101234, ¶ 9",
    ],
    [
      "2021-NCSC-57",
      "Supreme Court of North Carolina",
      undefined,
      "2021-NCSC-57, ¶ 9",
    ],
    [
      "2017-CA-01472-SCT",
      "Supreme Court of Mississippi",
      "2019-02-14",
      "2017-CA-01472-SCT, ¶ 9 (Miss. 2019)",
    ],
    [
      "93-2345",
      "Supreme Court of Louisiana",
      "1994-07-15",
      "93-2345, ¶ 9 (La. 7/15/94)",
    ],
  ])("%s", (number, court, date, expected) => {
    expect(note("us-indigo", neutral(number, court, date))).toBe(
      `<i>Couch v. Durrani</i>, ${expected}`,
    );
  });
});

test("a Czech note names a volume after the title", () => {
  expect(
    note(
      "cz",
      literature({ ...AUTHORED, volume: "2", language: "cs", place: "Praha" }),
    ),
  ).toBe(
    "SPECIMEN, J. Q., TEMPLATE, P. <i>The Invented Contract</i>. Sv. 2. 2. vyd. Praha: Sample Press, 2022",
  );
});

describe("an EU act and the Official Journal", () => {
  const act = (gazette: CitableStatute["gazette"]) =>
    statute(
      { country: "EU", title: "Regulation (EU) 2016/679", gazette },
      "Article 5",
    );
  const paged = act({
    series: "L",
    publishedOn: Temporal.PlainDate.from("2016-05-04"),
    place: { type: "page", issue: "119", page: "1" },
  });
  const unpaged = act({
    series: "L",
    publishedOn: Temporal.PlainDate.from("2024-04-17"),
    place: { type: "act", number: "2024/1083" },
  });

  test("EU style: in the first note where it is known, not in later ones", () => {
    expect(note("eu", paged)).toBe(
      "Article 5 of Regulation (EU) 2016/679 (OJ L 119, 4.5.2016, p. 1)",
    );
    expect(note("eu", unpaged)).toBe(
      "Article 5 of Regulation (EU) 2016/679 (OJ L, 2024/1083, 17.4.2024)",
    );
    const bare = "Article 5 of Regulation (EU) 2016/679";
    expect(note("eu", paged, LATER)).toBe(bare);
    expect(note("eu", act(null))).toBe(bare);
  });

  test("OSCOLA 4.4.1: by page, and by day since October 2023", () => {
    expect(note("oscola", paged)).toBe(
      "Regulation (EU) 2016/679 [2016] OJ L119/1, art 5",
    );
    expect(note("oscola", unpaged)).toBe(
      "Regulation (EU) 2016/679 [2024] OJ L 17.4.2024, art 5",
    );
  });
});

describe("a page of a PDF file is never named as a printed page", () => {
  test.each([
    ["cz", ", s. 12 PDF"],
    ["eu", ", PDF p. 12"],
    ["oscola", " PDF p 12"],
    ["us-indigo", " PDF p. 12 ("],
  ] as const)("%s", (style, expected) => {
    expect(note(style, literature(AUTHORED, pdfPage("12")))).toContain(
      expected,
    );
  });
});

describe("the European Court of Human Rights", () => {
  const judgment = {
    ...SILENT,
    caseNumber: "31443/96",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    country: "COE",
    court: "European Court of Human Rights",
    decisionDate: Temporal.PlainDate.from("2004-06-22"),
    decisionType: "judgment",
    formation: "grand-chamber",
    name: "Broniowski v. Poland",
  } as const satisfies DecisionSource;

  test.each([
    [
      "cz",
      "Rozsudek Evropského soudu pro lidská práva ze dne 22. 6. 2004, <i>Broniowski v. Poland</i>, č. stížnosti 31443/96, bod 150",
      "<i>Broniowski v. Poland</i>, č. stížnosti 31443/96, bod 150",
    ],
    [
      "eu",
      "Judgment of the European Court of Human Rights of 22 June 2004, <i>Broniowski</i> v <i>Poland</i>, application No 31443/96, paragraph 150",
      "Judgment in <i>Broniowski</i> v <i>Poland</i>, application No 31443/96, paragraph 150",
    ],
    [
      "us-indigo",
      "<i>Broniowski v. Poland</i>, App. No. 31443/96, ¶ 150 (Eur. Ct. H.R. June 22, 2004)",
      "<i>Broniowski</i>, App. No. 31443/96, ¶ 150",
    ],
  ] as const)(
    "%s gives the full date and the application number",
    (style, first, later) => {
      const cited = decision(judgment, paragraph("150"));
      expect(note(style, cited)).toBe(first);
      expect(note(style, cited, LATER)).toBe(later);
    },
  );

  test("its French kinds and several applications", () => {
    expect(
      note(
        "cz",
        decision({
          ...judgment,
          caseNumber: "31443/96, 1/97",
          decisionType: "décision",
        }),
      ),
    ).toBe(
      "Rozhodnutí Evropského soudu pro lidská práva ze dne 22. 6. 2004, <i>Broniowski v. Poland</i>, č. stížností 31443/96, 1/97",
    );
  });

  test("an item number is never given as an application number", () => {
    for (const style of ["cz", "eu", "oscola", "us-indigo"] as const) {
      const result = formatCitation({
        ...decision({ ...judgment, caseNumber: "001-61828" }),
        style,
        form: { type: "footnote", note: FIRST },
      });
      expect(result).toMatchObject({
        type: "incomplete",
        missing: ["case-number"],
      });
      expect(JSON.stringify(result)).not.toContain("001-61828");
    }
  });
});

test("a Czech act without a day says nothing of its later amendments", () => {
  expect(note("cz", statute(CZECH_ACT, "§ 2913 odst. 1"))).toBe(
    "§ 2913 odst. 1 zákona č. 89/2012 Sb., občanský zákoník",
  );
});
