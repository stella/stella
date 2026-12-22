import { describe, expect, test } from "bun:test";

import { normalizeUnicode } from "@stll/text-normalize";

import {
  CITATION_KIND,
  CITATION_KIND_EVIDENCE,
  classifyCitation,
  classifyCitationVerdict,
  proceduralKeysFromMetadata,
} from "@/api/handlers/case-law/citation-kind";

/**
 * The contexts below are the shapes real decisions use, because the
 * distinction is not a property of the citation string — the same case
 * number reads as authority in one sentence and as the case's own history
 * in another. Each case states which signal is expected to decide it.
 */

describe("a citation printed with its reporter entry is published authority", () => {
  const doctrine =
    "Extrémní rozpor je dán zejména tehdy, pokud hodnocení důkazů v napadeném rozhodnutí zcela absentuje";

  test("a reported ruling stays precedent in a sentence about a contested decision", () => {
    expect(
      classifyCitationVerdict({
        citationText: "III. ÚS 359/05",
        context: `${doctrine} [usnesení ze dne 23. 9. 2005 sp. zn. III. ÚS 359/05 (U 22/38 SbNU 579)].`,
      }),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.REPORTER,
    });
  });

  test("a Supreme Administrative Court report counts as well", () => {
    expect(
      classifyCitationVerdict({
        citationText: "6 As 1/2020",
        context: `${doctrine} (rozsudek sp. zn. 6 As 1/2020, č. 4055/2020 Sb. NSS).`,
      }).kind,
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  test("the reporter entry of another citation in the sentence says nothing about this one", () => {
    expect(
      classifyCitationVerdict({
        citationText: "7 Tdo 346/2025",
        context:
          "Napadené usnesení sp. zn. 7 Tdo 346/2025 vychází z nálezu sp. zn. III. ÚS 84/94 (N 34/3 SbNU 257).",
      }),
    ).toEqual({
      kind: CITATION_KIND.PROCEDURAL,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("a shorter docket does not read the entry of a longer one that ends the same", () => {
    expect(
      classifyCitationVerdict({
        citationText: "I. ÚS 359/05",
        context: `${doctrine} [sp. zn. I. ÚS 359/05; sp. zn. III. ÚS 359/05 (U 22/38 SbNU 579)].`,
      }).evidence,
    ).toBe(CITATION_KIND_EVIDENCE.CONTEXT);
  });

  test("the publisher's account still outranks the reporter entry", () => {
    expect(
      classifyCitationVerdict({
        citationText: "III. ÚS 359/05",
        citationKey: "iii.ús/359/05",
        proceduralKeys: new Set(["iii.ús/359/05"]),
        context: `sp. zn. III. ÚS 359/05 (U 22/38 SbNU 579)`,
      }).evidence,
    ).toBe(CITATION_KIND_EVIDENCE.PUBLISHER);
  });
});

describe("context decides when it speaks", () => {
  test("an appeal recital is procedural even for a supreme-court registry", () => {
    expect(
      classifyCitation({
        citationText: "č. j. 8 Co 39/2018",
        context:
          "o dovolání žalovaného proti rozsudku Krajského soudu v Ostravě ze dne 20. dubna 2018, č. j. 8 Co 39/2018-72, takto:",
      }),
    ).toBe(CITATION_KIND.PROCEDURAL);
  });

  test("a compare-cue marks precedent even for a lower-court registry", () => {
    // A regional judgment reported in the official collection is cited as
    // authority; the registry alone would have called this procedural.
    expect(
      classifyCitation({
        citationText: "sp. zn. 15 Ca 609/2000",
        context:
          "K tomu srov. rozsudek KS Ústí nad Labem ze dne 7. 2. 2003, sp. zn. 15 Ca 609/2000, publikovaný pod č. 551/2005 Sb. NSS.",
      }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  test("a settled-case-law cue marks precedent", () => {
    expect(
      classifyCitation({
        citationText: "sp. zn. 29 Cdo 1983/2013",
        context:
          "srov. shodně např. usnesení Nejvyššího soudu ze dne 29. 8. 2013, sp. zn. 29 Cdo 1983/2013",
      }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  // One cue per test, so removing any single alternative fails its test.
  test("a complaint against a court's conduct is procedural even for a supreme-court registry", () => {
    expect(
      classifyCitation({
        citationText: "sp. zn. 1 Tdo 4/2008",
        context:
          "postupom Najvyššieho súdu Slovenskej republiky sp. zn. 1 Tdo 4/2008 a jeho uznesením z 20. februára 2008",
      }),
    ).toBe(CITATION_KIND.PROCEDURAL);
  });

  test("the proceedings a complaint names are procedural", () => {
    expect(
      classifyCitation({
        citationText: "sp. zn. 1 Tdo 4/2008",
        context:
          "Najvyššieho súdu Slovenskej republiky v konaní vedenom pod sp. zn. 1 Tdo 4/2008 a jeho uznesením z 20. februára 2008",
      }),
    ).toBe(CITATION_KIND.PROCEDURAL);
  });

  test("the operative-part lead-in marks the recitals", () => {
    expect(
      classifyCitation({
        citationText: "sp. zn. 3 Tdo 48/2015",
        context:
          "a uznesením Najvyššieho súdu Slovenskej republiky sp. zn. 3 Tdo 48/2015 z 11. novembra 2015 a takto rozhodol:",
      }),
    ).toBe(CITATION_KIND.PROCEDURAL);
  });

  test("a precedent invoked by the ordinary Slovak formula stays precedent", () => {
    // `v konaní vedenom` alone would read as a recital; the Slovak
    // precedent verb makes it a tie, and the registry settles it.
    expect(
      classifyCitation({
        citationText: "sp. zn. II. ÚS 251/04",
        context:
          "Ústavný súd v konaní vedenom pod sp. zn. II. ÚS 251/04 konštatoval, že",
      }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  test("a file kept by the court below is procedural on context, not registry", () => {
    expect(
      classifyCitationVerdict({
        citationText: "sp. zn. 2 T 31/2006",
        context:
          "v trestnej veci vedenej okresným súdom pod sp. zn. 2 T 31/2006 (v nej bol sťažovateľovi uložený trest odňatia slobody)",
      }),
    ).toEqual({
      kind: CITATION_KIND.PROCEDURAL,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("first-instance file references are procedural", () => {
    expect(
      classifyCitation({
        citationText: "sp. zn. 19 C 332/2011",
        context:
          "vedené u Obvodního soudu pro Prahu 2 pod sp. zn. 19 C 332/2011, o dovolání žalované proti rozsudku Městského soudu v Praze",
      }),
    ).toBe(CITATION_KIND.PROCEDURAL);
  });

  test("pointing at a decision marks precedent, the recitals tying aside", () => {
    // From 4 Tdo 348/2023: the sentence points at a Supreme Court ruling for
    // what it held and names the first-instance court in the same breath, so
    // the recital cue alone carried it and hid a resolvable precedent.
    expect(
      classifyCitation({
        citationText: "sp. zn. 3 Tdo 759/2020",
        context:
          "kdy totožného pochybení se dopustil i soud prvního stupně. Předně poukazuje na usnesení Nejvyššího soudu sp. zn. 3 Tdo 759/2020, ze dne 7. 10. 2020, podle kterého je porušení zásady reformation in peius způsobilým dovolacím důvodem.",
      }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  test("a constitutional judgment is precedent beside a recital cue", () => {
    // From 4 Tdo 348/2023. The window reaches into the next paragraph, which
    // opens on the first-instance court, so the recital cue alone decided a
    // parenthetical invocation of the constitution.
    expect(
      classifyCitation({
        citationText: "I. ÚS 1135/17",
        context:
          "kolizi se zásadami vyjádřenými v hlavě páté Listiny (nález Ústavního soudu sp. zn. I. ÚS 1135/17, ze dne 1. 11. 2017). Za další zásadní pochybení soudu prvního stupně považuje",
      }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  test("pointing at a decision marks precedent past the noun it points through", () => {
    // Also from 4 Tdo 348/2023. Two things a stem spelled "poukaz na
    // usnesení" misses: the accent the past tense puts on the stem, and the
    // noun the sentence points through on its way to the decision.
    // The verdict names the tier, because this court's registry would reach
    // the same answer on its own and hide whether the cue fired at all.
    expect(
      classifyCitationVerdict({
        citationText: "III. ÚS 2899/19",
        context:
          "namítal jejich podjatost, a to z důvodu existence důvodných pochybností. Poukázal na závěry usnesení Ústavního soudu sp. zn. III. ÚS 2899/19 ze dne 30. 9. 2019. Z důvodů uvedených v poukazovaném usnesení nenapadal pak usnesení Vrchního soudu v Olomouci",
      }),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("pointing at a decision marks precedent on its own", () => {
    expect(
      classifyCitationVerdict({
        citationText: "sp. zn. 7 Tz 62/90",
        context:
          "Obviněný zároveň poukazuje na rozhodnutí Nejvyššího soudu sp. zn. 7 Tz 62/90 ze dne 11. 2. 1991, které řeší naznačenou problematiku.",
      }),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });
});

describe("the registry decides when context does not", () => {
  test("a published-court registry falls back to precedent", () => {
    expect(
      classifyCitation({
        citationText: "sp. zn. 21 Cdo 1234/2020",
        context: null,
      }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  test("a first-instance registry falls back to procedural", () => {
    expect(
      classifyCitation({ citationText: "27 Co 221/2019", context: null }),
    ).toBe(CITATION_KIND.PROCEDURAL);
  });

  test("a breach-of-law complaint is precedent", () => {
    // "Tz" is the Supreme Court's own register, decided and published by it.
    expect(
      classifyCitation({ citationText: "sp. zn. 7 Tz 62/90", context: null }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  test("a constitutional-court citation is precedent", () => {
    expect(
      classifyCitation({ citationText: "II. ÚS 251/04", context: null }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  test("a constitutional-court citation is precedent when its mark is decomposed", () => {
    // "Ú" as U+0055 U+0301, the form this publisher serves. A combining mark
    // is not a letter, so the registry read as a bare "U" and fell through.
    const decomposed = normalizeUnicode("I. ÚS 1135/17", "NFD");
    expect(decomposed).not.toBe("I. ÚS 1135/17");
    expect(classifyCitation({ citationText: decomposed, context: null })).toBe(
      CITATION_KIND.PRECEDENT,
    );
  });

  test("a Polish supreme-court registry is precedent", () => {
    expect(
      classifyCitation({
        citationText: "sygn. akt II CSK 123/20",
        context: null,
      }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  test("a chamber-less kolegium opinion is precedent", () => {
    // A "stanovisko" carries no chamber number, so the registry reader used
    // to find no mark at all and every opinion fell through to procedural —
    // the one document class issued specifically to unify practice. These
    // are real file numbers: the registers use disjoint number ranges, so a
    // shape invented from one would not stand in for the others.
    for (const citationText of [
      "Cpjn 203/2010",
      "sp. zn. Cpjn 206/2010",
      "Tpjn 300/2017",
      "sp. zn. Opjn 8/2006",
    ]) {
      expect(classifyCitation({ citationText, context: null })).toBe(
        CITATION_KIND.PRECEDENT,
      );
    }
  });

  test("a chamber-less first-instance mark is still procedural", () => {
    // The bare-mark reader promotes nothing on its own: an unlisted registry
    // falls through exactly as an unreadable one did.
    expect(
      classifyCitation({ citationText: "Nt 408/2023", context: null }),
    ).toBe(CITATION_KIND.PROCEDURAL);
  });

  test("a grand-chamber citation is precedent", () => {
    // Slovak grand-chamber numbers are senate-prefixed and slash-separated,
    // with no space after the senate; the Supreme Administrative Court's
    // spaces its mark instead. Both spellings have to reach the registry.
    for (const citationText of [
      "1VCdo/9/2025",
      "1VObdo/2/2026",
      "1 SVs 1/2021",
    ]) {
      expect(classifyCitation({ citationText, context: null })).toBe(
        CITATION_KIND.PRECEDENT,
      );
    }
  });

  test("a Polish legal-question resolution is precedent", () => {
    // The Roman chamber prefix drifts as chambers are reorganised, so the
    // mark alone decides.
    expect(
      classifyCitation({ citationText: "III PZP 1/21", context: null }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });

  test("context carrying both cues falls back to the registry", () => {
    // "srov." and an appeal recital in one window: the string alone cannot
    // arbitrate, so publication status decides rather than cue order.
    expect(
      classifyCitation({
        citationText: "sp. zn. 30 Cdo 1417/2016",
        context:
          "proti rozsudku odvolacího soudu, srov. rozsudek Nejvyššího soudu sp. zn. 30 Cdo 1417/2016",
      }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });
});

describe("the publisher outranks every heuristic", () => {
  const keys = new Set(["iiaca 123/19"]);

  test("a case the publisher lists as procedural history is procedural", () => {
    // Cues and registry both argue for precedent; the court's own
    // statement that this judgment is below it in the same case wins.
    expect(
      classifyCitation({
        citationText: "sygn. akt II ACa 123/19",
        citationKey: "iiaca 123/19",
        proceduralKeys: keys,
        context: "srov. wyrok Sądu Apelacyjnego, sygn. akt II ACa 123/19",
      }),
    ).toBe(CITATION_KIND.PROCEDURAL);
  });

  test("a case absent from that list still falls through to the cues", () => {
    expect(
      classifyCitation({
        citationText: "sygn. akt II CSK 999/20",
        citationKey: "iicsk 999/20",
        proceduralKeys: keys,
        context: "srov. wyrok Sądu Najwyższego, sygn. akt II CSK 999/20",
      }),
    ).toBe(CITATION_KIND.PRECEDENT);
  });
});

describe("proceduralKeysFromMetadata", () => {
  const identity = (caseNumber: string) => caseNumber.toLowerCase();

  test("reads the publisher's lower-court judgments", () => {
    expect([
      ...proceduralKeysFromMetadata(
        { lowerCourtJudgments: [{ caseNumber: "II ACa 123/19" }] },
        identity,
      ),
    ]).toEqual(["ii aca 123/19"]);
  });

  test("ignores the publisher's list of cited authorities", () => {
    // referencedCourtCases is the opposite claim: authorities the decision
    // cites, not judgments it passed through.
    expect(
      proceduralKeysFromMetadata(
        { referencedCourtCases: [{ caseNumber: "II CSK 1/20" }] },
        identity,
      ).size,
    ).toBe(0);
  });

  test("tolerates absent or malformed metadata", () => {
    expect(proceduralKeysFromMetadata(null, identity).size).toBe(0);
    expect(
      proceduralKeysFromMetadata({ lowerCourtJudgments: "nope" }, identity)
        .size,
    ).toBe(0);
  });
});

/**
 * Polish, where the registry prior used to be wrong for a whole court tier.
 *
 * Every test here asserts the evidence tier as well as the kind, which is
 * what makes one cue per test mean something: `CONTEXT` is only returned
 * when exactly one of the two cue lists matched, so a sentence that
 * accidentally carried a second cue would report `REGISTRY` and fail rather
 * than pass for the wrong reason. The cue tests all cite an unlisted
 * register (`I C`, a district civil number) or a listed one (`II CSK`), so
 * removing the cue under test flips the answer to the registry's default.
 */
describe("Polish cues and registries", () => {
  /** Falls back to procedural: the district registers are not authority. */
  const DISTRICT = "sygn. akt I C 1234/19";
  /** Falls back to precedent: the Supreme Court's civil cassation register. */
  const SUPREME = "sygn. akt II CSK 123/20";

  const contextVerdict = (citationText: string, context: string) =>
    classifyCitationVerdict({ citationText, context });

  test("por. points at an authority", () => {
    expect(
      contextVerdict(
        DISTRICT,
        "Por. stanowisko Sądu Najwyższego przyjęte w sprawie sygn. akt I C 1234/19.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("zob. points at an authority", () => {
    expect(
      contextVerdict(
        DISTRICT,
        "Zob. stanowisko Sądu Najwyższego przyjęte w sprawie sygn. akt I C 1234/19.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("tak też marks agreement with a cited holding", () => {
    expect(
      contextVerdict(
        DISTRICT,
        "Tak też Sąd Najwyższy w sprawie sygn. akt I C 1234/19.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("podobnie marks agreement with a cited holding", () => {
    expect(
      contextVerdict(
        DISTRICT,
        "Podobnie Sąd Najwyższy w sprawie sygn. akt I C 1234/19.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("zgodnie z marks reliance on a cited holding", () => {
    expect(
      contextVerdict(
        DISTRICT,
        "Zgodnie z poglądem przyjętym w sprawie sygn. akt I C 1234/19 roszczenie nie wygasło.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("w wyroku z dnia introduces a cited holding", () => {
    expect(
      contextVerdict(
        DISTRICT,
        "Sąd Najwyższy w wyroku z dnia 5 maja 2019 r., sygn. akt I C 1234/19, przyjął odmienne stanowisko.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("w uchwale introduces a cited resolution", () => {
    expect(
      contextVerdict(
        DISTRICT,
        "Sąd Najwyższy w uchwale sygn. akt I C 1234/19 rozstrzygnął tę rozbieżność.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("ugruntowan marks settled case law", () => {
    expect(
      contextVerdict(
        DISTRICT,
        "Pogląd ten jest ugruntowany w orzecznictwie, sygn. akt I C 1234/19.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("utrwalon marks settled case law", () => {
    expect(
      contextVerdict(
        DISTRICT,
        "Utrwalona linia orzecznicza, sygn. akt I C 1234/19, przyjmuje inaczej.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("zaskarżon names the judgment under appeal", () => {
    expect(
      contextVerdict(
        SUPREME,
        "Sąd oddalił apelację od zaskarżonego wyroku, sygn. akt II CSK 123/20.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PROCEDURAL,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("od wyroku names what the appeal was brought from", () => {
    expect(
      contextVerdict(
        SUPREME,
        "Skarga kasacyjna od wyroku Sądu Apelacyjnego, sygn. akt II CSK 123/20.",
      ),
    ).toEqual({
      kind: CITATION_KIND.PROCEDURAL,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("sygn. akt alone decides nothing", () => {
    // The citation prefix is not a cue and must never become one: it stands
    // in front of an authority and a recital alike, so a list carrying it
    // would push every Polish citation onto whichever side it was added to.
    expect(
      contextVerdict(
        "sygn. akt I ACa 1234/20",
        "wyrok Sądu Apelacyjnego w Warszawie, sygn. akt I ACa 1234/20",
      ),
    ).toEqual({
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.REGISTRY,
    });
  });

  test("an appellate mark is authority on the registry alone", () => {
    // One assertion per register, so dropping any single entry fails here.
    // The `z` marks are the interlocutory register of the same courts.
    for (const citationText of [
      "sygn. akt I ACa 1234/20",
      "sygn. akt II AKa 210/19",
      "sygn. akt III AUa 55/21",
      "sygn. akt I AGa 88/22",
      "sygn. akt III APa 12/18",
      "sygn. akt I ACz 431/17",
      "sygn. akt II AKz 902/20",
      "sygn. akt III AUz 71/21",
      "sygn. akt I AGz 64/22",
      "sygn. akt III APz 9/19",
    ]) {
      expect(classifyCitationVerdict({ citationText, context: null })).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
    }
  });

  test("a supreme-administrative mark is authority on the registry alone", () => {
    for (const citationText of [
      "sygn. akt II OSK 1234/19",
      "sygn. akt I FSK 456/18",
      "sygn. akt II GSK 789/20",
      "sygn. akt I OPS 3/19",
      "sygn. akt I FPS 2/18",
      "sygn. akt II GPS 1/17",
      "sygn. akt I ONP 4/06",
    ]) {
      expect(classifyCitationVerdict({ citationText, context: null })).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
    }
  });

  test("an administrative-court docket is authority on the registry alone", () => {
    for (const citationText of [
      "sygn. akt I SA/Wa 123/20",
      "II SAB/Wa 11/04",
      "III SA/Gl 1234/19",
      "VIII SA/Wa 5/20",
      "sygn. akt II SA/Łd 123/20",
      "II SPP/Wa 1/20",
      "sygn. akt II FSK 1226/21",
      "II GZ 15/04",
      "I OW 10/04",
      "I OZ 45/23",
      "I FNP 1/20",
      "SA/Wr 1234/98",
      "III SA 1234/01",
      "FPS 1/99",
      "sygn. akt OPK 1/97",
      "SA/Ł 1234/98",
      "sygn. akt I SA 1234-1236/98",
      "IISA/WR 12/01",
      "II GOK 2/18",
      "II OKW 1/24",
      "IV SA 123/04",
      "sygn. akt FSK 123/04",
      "SA 123/98",
    ]) {
      expect(classifyCitationVerdict({ citationText, context: null })).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
    }
  });

  test("a Tribunal or KIO docket is authority on the registry alone", () => {
    for (const citationText of [
      ...[
        "K",
        "SK",
        "P",
        "U",
        "W",
        "S",
        "Kp",
        "Pp",
        "Kpt",
        "Uw",
        "Kw",
        "Ts",
        "Tw",
        "T",
      ].map((prefix) => `${prefix} 2/26`),
      "sygn.: P. 12/98",
      "sygn. K. 7/95",
      "KPT 1/17",
      "KIO 1234/24",
      "KIO/UZP 1188/08",
      "KIO 2845/25, KIO 2846/25",
    ]) {
      expect(classifyCitationVerdict({ citationText, context: null })).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
    }
    // A common court's docket under a division stays its own history.
    expect(
      classifyCitationVerdict({
        citationText: "sygn. akt II K 12/20",
        context: null,
      }),
    ).toEqual({
      kind: CITATION_KIND.PROCEDURAL,
      evidence: CITATION_KIND_EVIDENCE.REGISTRY,
    });
  });

  test("common-court and malformed dockets do not read as administrative", () => {
    for (const citationText of [
      // A regional court's commercial register, title case.
      "sygn. akt XXIII Gz 12/20",
      // An NSA mark under a division the NSA does not have.
      "IV FSK 1/20",
      // A seat no administrative court sits in.
      "I SA/Xy 1/20",
      // A regional court beyond Warsaw's eight divisions.
      "IX SA/Wa 1/20",
      // A seatless `SA` after the reform.
      "III SA 1234/07",
    ]) {
      expect(classifyCitationVerdict({ citationText, context: null })).toEqual({
        kind: CITATION_KIND.PROCEDURAL,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
    }
  });

  test("the reviewed regional judgment is procedural by context", () => {
    expect(
      classifyCitationVerdict({
        citationText: "III SA/Wa 1234/19",
        context:
          "skargi kasacyjnej od wyroku Wojewódzkiego Sądu Administracyjnego " +
          "w Warszawie z dnia 10 marca 2020 r., III SA/Wa 1234/19",
      }),
    ).toEqual({
      kind: CITATION_KIND.PROCEDURAL,
      evidence: CITATION_KIND_EVIDENCE.CONTEXT,
    });
  });

  test("a district mark is not authority", () => {
    // The other half of the appellate entries: what a Polish appellate
    // judgment names as its own history stays procedural.
    expect(
      classifyCitationVerdict({ citationText: DISTRICT, context: null }),
    ).toEqual({
      kind: CITATION_KIND.PROCEDURAL,
      evidence: CITATION_KIND_EVIDENCE.REGISTRY,
    });
  });
});

describe("Hungarian registries and published designations", () => {
  const registryVerdict = (citationText: string) =>
    classifyCitationVerdict({ citationText, context: null });

  test("the Kúria's review registers are authority, with or without a panel", () => {
    for (const citationText of [
      "Pfv.V.20.675/2022/2",
      "Gfv.30.293/2022/11",
      "Mfv.10043/2022/5",
      "Bfv.II.1.234/2021/9",
      "Kfv.I.35.456/2020/8",
    ]) {
      expect(registryVerdict(citationText)).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
    }
  });

  test("first- and second-instance dockets are the case's history", () => {
    // Verbatim from the recorded Kúria decision Gfv.VI.30.197/2024/4, which
    // names the judgments under review by these dockets.
    for (const citationText of [
      "5.Gf.40.014/2023/15",
      "21.G.40.036/2022/64",
      "Gf.II.30.094/2014/6",
    ]) {
      expect(registryVerdict(citationText)).toEqual({
        kind: CITATION_KIND.PROCEDURAL,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
    }
  });

  test("a published designation is authority", () => {
    for (const citationText of [
      "BH2019. 19",
      "EBH 2018.G.3",
      "4/2021. Polgári jogegységi határozat",
      "1/2014. PK vélemény",
      "3123/2019. (V. 30.) AB határozat",
    ]) {
      expect(registryVerdict(citationText)).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
    }
  });
});

describe("authority registry recognition is independent of citation prefixes", () => {
  test("all supported Czech and Slovak prefixes expose the same registry", () => {
    for (const prefix of [
      "",
      "sp. zn. ",
      "sp.zn ",
      "č. j. ",
      "čj. ",
      "č. k. ",
      "sen. zn. ",
    ]) {
      for (const citationText of [
        "21 As 123/2020",
        "3 Cdo 12/2020",
        "II. ÚS 12/2020",
      ]) {
        expect(
          classifyCitationVerdict({
            citationText: `${prefix}${citationText}`,
            context: null,
          }),
        ).toEqual({
          kind: CITATION_KIND.PRECEDENT,
          evidence: CITATION_KIND_EVIDENCE.REGISTRY,
        });
      }
    }
  });

  test("insolvency review dockets are authority unless procedural evidence speaks", () => {
    for (const citationText of [
      "29 NSČR 12/2020",
      "sen. zn. 31 NSČR 12/2020",
    ]) {
      expect(classifyCitationVerdict({ citationText, context: null })).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
      expect(
        classifyCitation({
          citationText,
          context: `Napadené usnesení ${citationText}.`,
        }),
      ).toBe(CITATION_KIND.PROCEDURAL);
    }
  });
});

describe("only the citing sentence supplies kind cues", () => {
  test("procedural cues in adjacent sentences cannot demote an authority", () => {
    for (const neighbour of [
      "Napadený rozsudek byl zrušen.",
      "Odvolání bylo odmítnuto.",
    ]) {
      const sentence = "Soud otázku vyřešil v rozsudku čj. 21 As 123/2020.";
      for (const context of [
        `${neighbour} ${sentence}`,
        `${sentence} ${neighbour}`,
      ]) {
        expect(
          classifyCitation({ citationText: "čj. 21 As 123/2020", context }),
        ).toBe(CITATION_KIND.PRECEDENT);
      }
    }
  });

  test("precedent cues in adjacent sentences cannot promote procedural history", () => {
    for (const context of [
      "Judikatura byla přezkoumána. Řízení 12 Co 123/2020 skončilo.",
      "Řízení 12 Co 123/2020 skončilo. Judikatura byla přezkoumána.",
    ]) {
      expect(
        classifyCitation({ citationText: "12 Co 123/2020", context }),
      ).toBe(CITATION_KIND.PROCEDURAL);
    }
  });

  test("abbreviations and dates keep the invocation attached to the docket", () => {
    for (const citationText of ["12 Co 123/2020", "II. ÚS 12/2020"]) {
      expect(
        classifyCitationVerdict({
          citationText,
          context: `Srov. rozhodnutí ze dne 1. 2. 2020, sp. zn. ${citationText}. Napadený rozsudek byl zrušen.`,
        }),
      ).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.CONTEXT,
      });
    }
  });

  test("a citation the segmenter splits reads every sentence it spans", () => {
    for (const [citationText, context] of [
      ["sp. zn. 21 Cdo\n1234/2020", "Srov. sp. zn. 21 Cdo\n1234/2020 a dále."],
      ["21 Cdo 1234/2020! a", "Srov. 21 Cdo 1234/2020! a dále."],
    ] as const) {
      expect(classifyCitationVerdict({ citationText, context })).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.CONTEXT,
      });
    }
  });
});

test("whitespace around a citation does not reach into the sentence before", () => {
  expect(
    classifyCitation({
      citationText: " 12 Co 123/2020",
      context: "Judikatura byla přezkoumána. 12 Co 123/2020 skončilo.",
    }),
  ).toBe(CITATION_KIND.PROCEDURAL);
});

test("a statement about the case's own numbered proceedings stays procedural", () => {
  for (const proceedings of [
    "řízení vedeného pod",
    "řízení vedeném pod",
    "řízení vedené pod",
  ]) {
    expect(
      classifyCitation({
        citationText: "9 C 123/2020",
        context: `Soud konstatoval, že účastník nebyl stranou ${proceedings} sp. zn. 9 C 123/2020.`,
      }),
    ).toBe(CITATION_KIND.PROCEDURAL);
  }
});

describe("publication and procedural evidence across languages", () => {
  test.each(["cs", "sk", "pl", "en", "fr", "de", "fi", "hu", "lv", "el"])(
    "%s keeps published identifiers visible until the publisher identifies a review",
    (language) => {
      for (const citationText of [
        ...["C", "T", "F"].flatMap((court) =>
          ["-", "‑", " – ", "\u00ad"].flatMap((dash) =>
            ["12", "2012"].map((year) => `${court}${dash}73/${year}`),
          ),
        ),
        "EU:T:2026:35",
        "ECLI:EU:C:2026:838",
        "ECLI:SK:OSKE1:2018:7117220342.4",
        "ECLI:NL:HR:2024:17",
      ]) {
        const input = {
          language,
          citationText,
          context: null,
          citationKey: citationText,
        };
        expect(classifyCitationVerdict(input)).toEqual({
          kind: CITATION_KIND.PRECEDENT,
          evidence: CITATION_KIND_EVIDENCE.REGISTRY,
        });
        expect(
          classifyCitationVerdict({
            ...input,
            proceduralKeys: new Set([citationText]),
          }),
        ).toEqual({
          kind: CITATION_KIND.PROCEDURAL,
          evidence: CITATION_KIND_EVIDENCE.PUBLISHER,
        });
      }
    },
  );

  test.each(["fr", "de", "fi", "en", "lv"])(
    "%s cannot infer history from a missing cue list",
    (language) => {
      const input = {
        language,
        citationText: "[2020] UKSC 12",
        context: "napadené rozhodnutí [2020] UKSC 12",
      };
      expect(classifyCitation(input)).toBe(CITATION_KIND.PRECEDENT);
    },
  );

  test.each(["hu", "de", "en", "cs"])(
    "%s leaves a case number whose court is read to its registry",
    (language) => {
      // Lower-court dockets of the case's own history, Hungarian and Czech.
      for (const citationText of [
        "5.Gf.40.014/2023/15",
        "21.G.40.036/2022/64",
        "15 C 73/2024",
      ]) {
        expect(
          classifyCitationVerdict({ language, citationText, context: null }),
        ).toEqual({
          kind: CITATION_KIND.PROCEDURAL,
          evidence: CITATION_KIND_EVIDENCE.REGISTRY,
        });
      }
      expect(
        classifyCitationVerdict({
          language,
          citationText: "Pfv.V.20.675/2022/2",
          context: null,
        }),
      ).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
    },
  );

  test.each(["fr", "de", "fi", "en", "lv"])(
    "%s keeps an unread court visible without cue evidence",
    (language) => {
      expect(
        classifyCitationVerdict({
          language,
          citationText: "NC/12/2019",
          context: null,
        }),
      ).toEqual({
        kind: CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.NO_CUES,
      });
    },
  );
});

describe("a case number whose court cannot be read stays visible", () => {
  test.each(["cs", "sk", "pl"])(
    "%s keeps an unread court as precedent and leaves named registries to decide",
    (language) => {
      for (const citationText of ["NC/12/2019", "sp. zn. NC/12/2019"]) {
        expect(
          classifyCitationVerdict({ language, citationText, context: null }),
        ).toEqual({
          kind: CITATION_KIND.PRECEDENT,
          evidence: CITATION_KIND_EVIDENCE.UNKNOWN_COURT,
        });
      }
      expect(
        classifyCitationVerdict({
          language,
          citationText: "15 C 73/2024",
          context: null,
        }),
      ).toEqual({
        kind: CITATION_KIND.PROCEDURAL,
        evidence: CITATION_KIND_EVIDENCE.REGISTRY,
      });
    },
  );
});
