import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import {
  PUBLIC_CASE_LAW_COUNTRIES,
  publicCaseLawCountry,
} from "@stll/api-contract/case-law-launch-readiness";
import {
  CITATION_RELATION_UNCERTAIN,
  CITATION_RELATIONS,
} from "@stll/api-contract/citation-check";
import type { CitationRelation } from "@stll/api-contract/citation-check";
import {
  decisionDocketGrammarForJurisdiction,
  parseDecisionDocket,
} from "@stll/api-contract/decision-docket-grammar";
import {
  DECISION_IDENTITY_READ,
  exactDecisionMatches,
} from "@stll/api-contract/decision-query-intent";
import type { FailureReason } from "@stll/errors";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  answerCitedReads,
  CITATION_RELATION_RUBRICS,
  readCitationRelation,
  readCitedDecision,
  statedKindOfCitation,
} from "@/api/handlers/case-law/citations/check.logic";
import type { DecisionIdentityRow } from "@/api/handlers/case-law/decisions/lookup-by-identity";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { NO_SOURCE } from "@/api/lib/workflow/decisions/answer-questions";
import type { Decision } from "@/api/lib/workflow/decisions/decide";
import type { ChoiceAnswer } from "@/api/lib/workflow/decisions/system-one";

const EU = publicCaseLawCountry("EU") ?? panic("EU is public");
const CZE = publicCaseLawCountry("CZE") ?? panic("CZE is public");
const POL = publicCaseLawCountry("POL") ?? panic("POL is public");

/** Distinct decision ids, spelled so they are readable. */
const decisionId = (ordinal: string) =>
  toSafeId<"caseLawDecision">(`00000000-0000-7000-8000-00000000000${ordinal}`);

const decisionRow = (
  overrides: Partial<DecisionIdentityRow> & { id: SafeId<"caseLawDecision"> },
): DecisionIdentityRow => ({
  caseNumber: "21 Cdo 1234/2020",
  caseNumberType: "case-number",
  country: "CZE",
  court: "Nejvyšší soud",
  courtAbbreviation: null,
  decisionDate: "2020-06-01",
  decisionType: null,
  decisionTypeKind: null,
  ecli: null,
  identifiers: [],
  language: "cs",
  languageAlternates: [],
  slug: null,
  ...overrides,
});

const czechValue = (
  reads: readonly { country: string; value: string }[],
): string | undefined => reads.find((read) => read.country === "CZE")?.value;

const docketValues = (citation: string) =>
  readCitedDecision(citation).map((read) => ({
    country: read.country,
    kind: read.intent.kind,
    value:
      read.intent.kind === "docket" ? read.intent.family : read.intent.value,
    sheet:
      read.intent.kind === "docket" && read.intent.selector.kind === "sheet"
        ? read.intent.selector.value
        : null,
  }));

describe("reading a decision reference out of prose", () => {
  test("reads the Czech spellings a judgment and a brief actually print", () => {
    for (const citation of [
      "sp. zn. 21 Cdo 1234/2020",
      "sp.zn. 21 Cdo 1234/2020",
      "21 Cdo 1234/2020",
      "  21 Cdo 1234/2020  ",
      "č. j. 21 Cdo 1234/2020-130",
      "čj. 21 Cdo 1234/2020 - 130",
    ]) {
      const reads = docketValues(citation);
      // The prefix names the register and the trailing group names a sheet of
      // the court file; neither is part of the docket, so every spelling above
      // has to reduce to the one file.
      // Each jurisdiction reads the docket in its own grammar; the Czech one
      // is the one this reference is written for.
      expect(reads.map((read) => read.kind)).not.toContain("ecli");
      expect(czechValue(reads)).toBe("21 Cdo 1234/2020");
    }
  });

  test("keeps the printed sheet as the decision the reference names", () => {
    for (const citation of [
      "č. j. 21 Cdo 1234/2020-130",
      "čj. 21 Cdo 1234/2020 - 130",
    ]) {
      expect(
        docketValues(citation).find(({ country }) => country === "CZE")?.sheet,
        citation,
      ).toBe("130");
    }
    expect(
      docketValues("sp. zn. 21 Cdo 1234/2020").find(
        ({ country }) => country === "CZE",
      )?.sheet,
    ).toBeNull();
  });

  test("reads a Constitutional Court docket with or without the word before it", () => {
    // The shared reader finds a reference among a few words of prose, so the
    // decision type a brief prints before the docket does not hide it.
    for (const citation of [
      "sp. zn. I. ÚS 1234/20",
      "nález sp. zn. I. ÚS 1234/20",
    ]) {
      expect(czechValue(docketValues(citation))).toBe("I. ÚS 1234/20");
    }
  });

  test("finds a Court of Justice case of the 1980s under either spelling it is stored under", () => {
    // A commentary or an older judgment cites the case as the Court numbered
    // it then; the corpus holds its versions under that number and under the
    // `C-` it was later given. Either printing finds both, and no other case.
    const stored = [
      { caseNumber: "C-905/86", ecli: "ECLI:EU:C:1988:901" },
      { caseNumber: "905/86", ecli: "ECLI:EU:C:1988:901" },
      { caseNumber: "C-905/87", ecli: "ECLI:EU:C:1988:907" },
    ];
    for (const citation of [
      "Novák a další, 905/86",
      "905/86",
      "věc 905/86",
      "C-905/86",
    ]) {
      const found = readCitedDecision(citation)
        .filter((read) => String(read.country) === "EU")
        .flatMap(({ intent }) => exactDecisionMatches(intent, stored));
      expect(
        found.map(({ caseNumber }) => caseNumber),
        citation,
      ).toEqual(["C-905/86", "905/86"]);
    }
  });

  test("reads an ECLI by the country its own second field names", () => {
    const reads = docketValues("ECLI:CZ:NS:2020:21.CDO.1234.2020.1");
    expect(reads.map((read) => [String(read.country), read.kind])).toEqual([
      ["CZE", "ecli"],
    ]);
  });

  test("declines a reference from a jurisdiction with no corpus here", () => {
    // France publishes ECLIs; this deployment holds no French decisions, so
    // the reference names nothing rather than being checked against a
    // neighbouring corpus.
    expect(readCitedDecision("ECLI:FR:CCASS:2019:AP00123")).toEqual([]);
  });

  test("declines prose that names no identifier", () => {
    expect(readCitedDecision("the Supreme Court held otherwise")).toEqual([]);
    expect(readCitedDecision("   ")).toEqual([]);
  });

  test("names only jurisdictions whose corpus this deployment admits", () => {
    const reads = readCitedDecision("21 Cdo 1234/2020");
    expect(reads.length).toBeGreaterThan(0);
    for (const { country } of reads) {
      expect(PUBLIC_CASE_LAW_COUNTRIES).toContain(country);
    }
  });

  test("a bare docket is well-formed in more than one declared grammar", () => {
    // This is why the reader hands the lookup every jurisdiction that claims
    // a docket instead of taking the first grammar that accepts it:
    // `30 Cdo 3130/2021` parses in the Czech grammar and in the Slovak one,
    // so grammar order would silently decide which corpus answers a citation.
    const claiming = CASE_LAW_JURISDICTIONS.filter(
      (jurisdiction) =>
        parseDecisionDocket("30 Cdo 3130/2021", {
          grammar: decisionDocketGrammarForJurisdiction(jurisdiction),
        }) !== null,
    );
    expect(claiming.length).toBeGreaterThan(1);
  });
});

describe("what a citation answers to", () => {
  const stored = (
    id: string,
    caseNumber: string,
    overrides: Partial<DecisionIdentityRow> = {},
  ) =>
    decisionRow({
      id: decisionId(id),
      caseNumber,
      identifiers: [
        { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: caseNumber },
      ],
      exactIdentityRead: DECISION_IDENTITY_READ.COMPLETE,
      ...overrides,
    });
  const generalCourtCase = stored("1", "T-812/95", {
    country: "EU",
    court: "General Court",
    language: "en",
  });

  const noKind = () => null;
  const judgmentStated = () => "judgment" as const;
  const unstated = { statedKind: noKind, chosenId: null } as const;
  const answer = (
    citation: string,
    rows: readonly DecisionIdentityRow[],
    options: Parameters<typeof answerCitedReads>[2] = unstated,
  ) => answerCitedReads(readCitedDecision(citation), rows, options);
  const idsOf = (rows: readonly DecisionIdentityRow[]) =>
    rows.map(({ id }) => String(id));

  // A Court of Justice case whose Advocate General delivered an opinion
  // before the judgment: both are stored under the case's number.
  const courtOfJustice = {
    country: "EU",
    court: "Court of Justice",
    language: "en",
  } as const;
  const opinion = stored("11", "C-131/12", {
    ...courtOfJustice,
    decisionDate: "2013-06-25",
    decisionType: "opinion",
    decisionTypeKind: "opinion",
  });
  const judgment = stored("12", "C-131/12", {
    ...courtOfJustice,
    decisionDate: "2014-05-13",
    decisionType: "judgment",
    decisionTypeKind: "judgment",
  });
  const order = stored("13", "C-131/12", {
    ...courtOfJustice,
    decisionDate: "2014-09-01",
    decisionType: "order",
    decisionTypeKind: "order",
  });

  // The number may be another court's case than the one held, so even the
  // one case found is offered, never checked in the reader's place.
  test("an EU number without its court letter offers its candidates", () => {
    expect(answer("812/95", [generalCourtCase])).toEqual({
      type: "candidates",
      candidates: [generalCourtCase],
      truncated: false,
    });
  });

  test("the same number with its letter is the decision checked", () => {
    expect(answer("T-812/95", [generalCourtCase])).toEqual({
      type: "decision",
      decision: generalCourtCase,
    });
  });

  test("a bare number cites the judgment, never the Advocate General's opinion", () => {
    expect(answer("C-131/12", [opinion, judgment])).toEqual({
      type: "decision",
      decision: judgment,
    });
  });

  test("a citation that names the opinion is the opinion", () => {
    const claim =
      "As the Opinion of Advocate General Jääskinen in C-131/12 explains, the operator controls the data.";
    const statedKind = (country: Parameters<typeof statedKindOfCitation>[2]) =>
      statedKindOfCitation(claim, "C-131/12", country);
    expect(statedKind(EU)).toBe("opinion");
    expect(
      answer("C-131/12", [opinion, judgment], { statedKind, chosenId: null }),
    ).toEqual({ type: "decision", decision: opinion });
  });

  test("a number holding a judgment and an order offers both", () => {
    const answered = answer("C-131/12", [opinion, judgment, order]);
    expect(answered.type).toBe("candidates");
    expect(
      answered.type === "candidates" ? idsOf(answered.candidates) : [],
    ).toEqual(idsOf([judgment, order]));
  });

  test("a number holding only the opinion answers with it, never as the decision", () => {
    expect(answer("C-131/12", [opinion])).toEqual({
      type: "other_kind",
      held: [opinion],
      truncated: false,
    });
  });

  test("a court's own opinion is its decision under a bare number", () => {
    // The Czech plenary `stanovisko` is the court's own, cited by its number.
    const plenary = stored("14", "Cpjn 23/2016", {
      decisionType: "stanovisko",
      decisionTypeKind: "opinion",
    });
    expect(answer("Cpjn 23/2016", [plenary])).toEqual({
      type: "decision",
      decision: plenary,
    });
  });

  test("several decisions in one file are the reader's choice, never the most recent", () => {
    const earlier = stored("2", "21 Cdo 1234/2020", {
      decisionDate: "2020-06-01",
    });
    const later = stored("3", "21 Cdo 1234/2020", {
      decisionDate: "2021-03-04",
    });
    const answered = answer("sp. zn. 21 Cdo 1234/2020", [earlier, later]);
    expect(answered.type).toBe("candidates");
    expect(
      answered.type === "candidates" ? idsOf(answered.candidates) : [],
    ).toEqual(idsOf([earlier, later]));
  });

  test("the printed sheet picks its decision out of a file that holds several", () => {
    const onSheet = stored("15", "21 Cdo 1234/2020", { sheetNumber: "130" });
    const sibling = stored("16", "21 Cdo 1234/2020", { sheetNumber: "98" });
    expect(answer("č. j. 21 Cdo 1234/2020-130", [onSheet, sibling])).toEqual({
      type: "decision",
      decision: onSheet,
    });
  });

  test("one decision held under the reference is the decision checked", () => {
    const only = stored("4", "21 Cdo 1234/2020");
    expect(answer("sp. zn. 21 Cdo 1234/2020", [only])).toEqual({
      type: "decision",
      decision: only,
    });
  });

  test("a reference answering in two corpora is the reader's choice", () => {
    const reads = readCitedDecision("30 Cdo 3130/2021");
    const holders = reads.map(({ country }, index) =>
      stored(String(5 + index), "30 Cdo 3130/2021", { country }),
    );
    expect(reads.length).toBeGreaterThan(1);
    const answered = answerCitedReads(reads, holders, unstated);
    expect(answered.type).toBe("candidates");
    expect(
      answered.type === "candidates" ? idsOf(answered.candidates) : [],
    ).toEqual(idsOf(holders));
  });

  test("a read cut before every holder says its candidates are not all", () => {
    const cut = [judgment, order].map((row) => ({
      ...row,
      exactIdentityRead: DECISION_IDENTITY_READ.TRUNCATED,
    }));
    expect(answer("C-131/12", cut)).toEqual({
      type: "candidates",
      candidates: cut,
      truncated: true,
    });
  });

  test("a read cut before it matched anything is not a complete absence", () => {
    const cut = stored("6", "C-132/12", {
      ...courtOfJustice,
      exactIdentityRead: DECISION_IDENTITY_READ.TRUNCATED,
    });
    expect(answer("C-131/12", [cut])).toEqual({
      type: "none",
      truncated: true,
    });
  });

  test("one decision beside a cut read of another corpus is not the only one", () => {
    const reads = readCitedDecision("30 Cdo 3130/2021");
    const [first, second] = reads;
    if (first === undefined || second === undefined) {
      panic("The docket must read in two corpora");
    }
    const held = stored("7", "30 Cdo 3130/2021", { country: first.country });
    const unrelated = stored("8", "30 Cdo 3131/2021", {
      country: second.country,
      exactIdentityRead: DECISION_IDENTITY_READ.TRUNCATED,
    });
    expect(
      answerCitedReads([first, second], [held, unrelated], unstated),
    ).toEqual({ type: "candidates", candidates: [held], truncated: true });
  });

  test("a decision the reader chose among those listed is the one checked", () => {
    const chosen = (rows: readonly DecisionIdentityRow[], id: string) =>
      answer("C-131/12", rows, { statedKind: noKind, chosenId: id });
    expect(chosen([opinion, judgment, order], String(order.id))).toEqual({
      type: "decision",
      decision: order,
    });
    // The opinion held alone is listed, so it can be chosen.
    expect(chosen([opinion], String(opinion.id))).toEqual({
      type: "decision",
      decision: opinion,
    });
  });

  test("only a decision the citation's own reads answered can be chosen", () => {
    // Each row was read, but none of these is what the citation answers to.
    expect(
      answer("C-131/12", [judgment, generalCourtCase], {
        statedKind: noKind,
        chosenId: String(generalCourtCase.id),
      }),
    ).toEqual({ type: "none", truncated: false });
    // The opinion is not offered beside the judgment and the order.
    expect(
      answer("C-131/12", [opinion, judgment, order], {
        statedKind: noKind,
        chosenId: String(opinion.id),
      }),
    ).toEqual({ type: "none", truncated: false });
    // A decision of another kind in one corpus is not listed while another
    // corpus holds the kind named, so it cannot be chosen either.
    const reads = readCitedDecision("30 Cdo 3130/2021");
    const [first, second] = reads;
    if (first === undefined || second === undefined) {
      expect.unreachable("the reference reads in two corpora");
    }
    const named = stored("19", "30 Cdo 3130/2021", {
      country: first.country,
      decisionTypeKind: "judgment",
    });
    const otherKind = stored("20", "30 Cdo 3130/2021", {
      country: second.country,
      decisionTypeKind: "order",
    });
    expect(
      answerCitedReads(reads, [named, otherKind], {
        statedKind: judgmentStated,
        chosenId: null,
      }),
    ).toEqual({ type: "decision", decision: named });
    expect(
      answerCitedReads(reads, [named, otherKind], {
        statedKind: judgmentStated,
        chosenId: String(otherKind.id),
      }),
    ).toEqual({ type: "none", truncated: false });
    // A decision whose type names no one kind may be the judgment named.
    for (const decisionTypeKind of [null, "other"] as const) {
      const unnamed = stored("21", "30 Cdo 3130/2021", {
        country: second.country,
        decisionTypeKind,
      });
      expect(
        answerCitedReads(reads, [named, unnamed], {
          statedKind: judgmentStated,
          chosenId: null,
        }),
      ).toMatchObject({ type: "candidates", candidates: [named, unnamed] });
    }
    // A cut read may hold the judgment past where it stopped.
    const cut = stored("22", "30 Cdo 3130/2021", {
      country: second.country,
      decisionTypeKind: "order",
      exactIdentityRead: DECISION_IDENTITY_READ.TRUNCATED,
    });
    expect(
      answerCitedReads(reads, [named, cut], {
        statedKind: judgmentStated,
        chosenId: null,
      }),
    ).toEqual({
      type: "candidates",
      candidates: [named, cut],
      truncated: true,
    });
    const onSheet = stored("17", "21 Cdo 1234/2020", { sheetNumber: "130" });
    const sibling = stored("18", "21 Cdo 1234/2020", { sheetNumber: "98" });
    expect(
      answerCitedReads(
        readCitedDecision("č. j. 21 Cdo 1234/2020-130"),
        [onSheet, sibling],
        { statedKind: noKind, chosenId: String(sibling.id) },
      ),
    ).toEqual({ type: "none", truncated: false });
  });

  test("a citation mentioned twice states a kind only where every mention does", () => {
    for (const [claim, citation, kind] of [
      [
        "The order in T-12/20 was upheld, and the order in T-12/20 stands.",
        "T-12/20",
        "order",
      ],
      // A parenthesis pointing back to the citation before it.
      [
        "The order in T-12/20 dismissed the action (T-12/20, para. 15).",
        "T-12/20",
        "order",
      ],
      [
        "The Opinion of Advocate General Kokott in C-131/12 argued it (C-131/12, para. 50).",
        "C-131/12",
        "opinion",
      ],
      [
        "The order in T-12/20 dismissed the action (see T-12/20, para. 15).",
        "T-12/20",
        "order",
      ],
      [
        "The order in T-12/20 dismissed the action (Case T-12/20, para. 15).",
        "T-12/20",
        "order",
      ],
      [
        "The order in T-12/20 dismissed the action [cf. T-12/20, para. 15].",
        "T-12/20",
        "order",
      ],
    ] as const) {
      expect(statedKindOfCitation(claim, citation, EU), claim).toBe(kind);
    }
    for (const [claim, citation] of [
      [
        "The order in T-12/20 was followed by the judgment in T-12/20.",
        "T-12/20",
      ],
      // A bare mention names the number's own decision.
      [
        "In C-131/12, the Court departed from the Opinion of Advocate General Jääskinen in C-131/12.",
        "C-131/12",
      ],
      [
        "After the interim order in T-12/20, the Court ruled in T-12/20.",
        "T-12/20",
      ],
    ] as const) {
      // Each mention alone states a kind; together they disagree.
      expect(statedKindOfCitation(claim, citation, EU), claim).toBeNull();
    }
  });

  test("the kind a claim states is read where the citation stands as a whole", () => {
    // A no-break space in the document, a single space in the citation.
    expect(
      statedKindOfCitation(
        "Podle usnesení sp. zn. 21 Cdo 1234/2020 soud",
        "21 Cdo 1234/2020",
        CZE,
      ),
    ).toBe("order");
    // Not inside the longer reference printed first.
    expect(
      statedKindOfCitation("See T-812/95 and order in 812/95", "812/95", EU),
    ).toBe("order");
    // Nor inside one printed with an en dash.
    expect(
      statedKindOfCitation("See T–812/95 and order in 812/95", "812/95", EU),
    ).toBe("order");
    expect(statedKindOfCitation("The judgment stands.", " ", EU)).toBeNull();
    // A kind word in the citation itself.
    expect(statedKindOfCitation("", "rozsudek 21 Cdo 1234/2020", CZE)).toBe(
      "judgment",
    );
    expect(
      statedKindOfCitation("unrelated text", "21 Cdo 1234/2020", CZE),
    ).toBeNull();
  });

  test("the citation's words and the claim's before it read as one", () => {
    // A kind written right before the reference, inside the citation.
    expect(
      statedKindOfCitation(
        "Zob. opinia rzecznika generalnego C-131/12",
        "opinia rzecznika generalnego C-131/12",
        EU,
      ),
    ).toBe("opinion");
    // A bare opinion word is a view, inside the citation too.
    expect(
      statedKindOfCitation("Zob. opinia C-131/12", "opinia C-131/12", EU),
    ).toBeNull();
    // A title the citation starts in the middle of.
    expect(
      statedKindOfCitation(
        "See AG Kokott in C-131/12",
        "AG Kokott in C-131/12",
        EU,
      ),
    ).toBe("opinion");
    // A word before the citation still makes its kind word prose.
    expect(
      statedKindOfCitation(
        "the EU legal order in T-12/20",
        "order in T-12/20",
        EU,
      ),
    ).toBeNull();
    // A docket's senate and register words state nothing and take no room.
    expect(
      statedKindOfCitation(
        "postanowieniem Sądu Najwyższego z dnia 12 maja 2020 r., sygn. akt III CZP 29/05",
        "III CZP 29/05",
        POL,
      ),
    ).toBe("order");
    expect(
      statedKindOfCitation(
        "Zob. postanowienie III CZP 29/05",
        "III CZP 29/05",
        POL,
      ),
    ).toBe("order");
    // Each corpus reads the citation in its own grammar: a Czech docket may
    // begin with the word an EU citation states its kind with.
    expect(statedKindOfCitation("See Order 2/13", "Order 2/13", EU)).toBe(
      "order",
    );
    expect(
      statedKindOfCitation("See Order 2/13", "Order 2/13", CZE),
    ).toBeNull();
    // A no-break hyphen in the document, a plain one in the citation.
    expect(
      statedKindOfCitation(
        "As the Opinion of Advocate General Kokott in C‑131/12 explains",
        "C-131/12",
        EU,
      ),
    ).toBe("opinion");
    // Another citation's kind word is not this one's.
    expect(
      statedKindOfCitation(
        "sentencia Alpha (C-268/13), apartado 22. Véase el auto Beta (C-144/11)",
        "C-144/11",
        EU,
      ),
    ).toBeNull();
  });

  test("nothing held is nothing", () => {
    expect(answer("T-812/95", [])).toEqual({
      type: "none",
      truncated: false,
    });
  });
});

describe("shaping what the decision model answered", () => {
  const sources = [
    { id: "p1", text: "The court held that the limitation period runs anew." },
    { id: "p2", text: "The appellant argued otherwise." },
  ];
  const decided = (
    choice: CitationRelation,
    probability: number,
  ): Decision<ChoiceAnswer<CitationRelation>> => ({
    state: "decided",
    source: "decision-model",
    model: "jev-test",
    evidence: null,
    probability,
    confidence: probability,
    answer: {
      type: "choice",
      choice,
      probabilities: {
        supports: choice === "supports" ? probability : 0,
        contradicts: choice === "contradicts" ? probability : 0,
        does_not_address: choice === "does_not_address" ? probability : 0,
      },
      confidence: probability,
    },
  });
  const decidedWhere = (choice: string): Decision<ChoiceAnswer> => ({
    state: "decided",
    source: "decision-model",
    model: "jev-test",
    evidence: null,
    probability: 0.9,
    confidence: 0.9,
    answer: {
      type: "choice",
      choice,
      probabilities: { [choice]: 0.9 },
      confidence: 0.9,
    },
  });

  test("a decided reading keeps its relation and the passage it rests on", () => {
    const read = readCitationRelation({
      relation: decided("supports", 0.92),
      where: decidedWhere("p1"),
      sources,
    });
    expect(read).toEqual({
      type: "read",
      reading: {
        relation: "supports",
        probability: 0.92,
        confidence: 0.92,
        passage: { anchor: "p1", text: sources[0]?.text ?? "" },
      },
    });
  });

  test("an answer under the floor or a refusal is an uncertain reading", () => {
    for (const reason of ["below-floor", "refusal"] as const) {
      const read = readCitationRelation({
        relation: {
          state: "undecided",
          reason,
          confidence: reason === "below-floor" ? 0.4 : null,
          source: "decision-model",
          model: "jev-test",
        },
        where: decidedWhere("p1"),
        sources,
      });
      expect(read).toEqual({
        type: "read",
        reading: {
          relation: CITATION_RELATION_UNCERTAIN,
          probability: null,
          confidence: reason === "below-floor" ? 0.4 : null,
          passage: null,
        },
      });
    }
  });

  test("no model and a failed call are not readings", () => {
    const undecided = (
      open:
        | { reason: "no-backend" }
        | { reason: "failed"; failureReason: FailureReason },
    ) =>
      readCitationRelation({
        relation: {
          state: "undecided",
          ...open,
          confidence: null,
          source: "decision-model",
          model: null,
        },
        where: null,
        sources,
      });
    expect(undecided({ reason: "no-backend" })).toEqual({
      type: "failed",
      reason: "no_model",
    });
    expect(
      undecided({ reason: "failed", failureReason: "network_timeout" }),
    ).toEqual({
      type: "failed",
      reason: "failed",
      failureReason: "network_timeout",
    });
  });

  test("a reading resting on no listed passage carries none", () => {
    for (const where of [decidedWhere(NO_SOURCE), null]) {
      const read = readCitationRelation({
        relation: decided("does_not_address", 0.95),
        where,
        sources,
      });
      expect(read.type === "read" ? read.reading.passage : "failed").toBeNull();
    }
  });

  test("a passage the request never offered is a transport bug, not a value", () => {
    expect(() =>
      readCitationRelation({
        relation: decided("supports", 0.9),
        where: decidedWhere("p9"),
        sources,
      }),
    ).toThrow("a passage the request did not offer");
  });
});

describe("the relation vocabulary", () => {
  test("every relation is written up for the lawyer reading the answer", () => {
    for (const { criteria } of Object.values(CITATION_RELATION_RUBRICS)) {
      expect(Object.keys(criteria).toSorted()).toEqual(
        [...CITATION_RELATIONS].toSorted(),
      );
    }
  });
});
