import { describe, expect, it } from "bun:test";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  extractItalianConstitutionalCitations,
  type ItalianCitationExtractionStats,
} from "./it-constitutional-citations";

const emptyStats = (): ItalianCitationExtractionStats => ({
  extracted: 0,
  rejectedNonCc: 0,
  skippedFuture: 0,
  skippedSelf: 0,
  skippedUnclear: 0,
});

describe("extractItalianConstitutionalCitations", () => {
  it("extracts basic sentenza, ordinanza, slash, and date-first forms with exact UTF-16 offsets", () => {
    const text =
      "Come affermato da questa Corte con sentenza n. 10 del 1980, ordinanza n. 5/2001, " +
      "sentenza 11 giugno 2003, n. 201 e ordinanza n. 12/98.";
    const citations = extractItalianConstitutionalCitations(
      [{ index: 2, text }],
      {
        decisionYear: 2020,
        decisionNumber: 1,
      },
    );

    expect(
      citations.map((c) => [
        c.identifierValue,
        c.printedKind,
        c.citedDecisionTypeHint,
      ]),
    ).toEqual([
      ["ECLI:IT:COST:1980:10", "S", "judgment"],
      ["ECLI:IT:COST:2001:5", "O", "order"],
      ["ECLI:IT:COST:2003:201", "S", "judgment"],
      ["ECLI:IT:COST:1998:12", "O", "order"],
    ]);

    for (const c of citations) {
      expect(c.identifierType).toBe(DECISION_IDENTIFIER_TYPES.ECLI);
      expect(c.sectionIndex).toBe(2);
      expect(text.slice(c.start, c.end)).toBe(c.citationText);
    }
  });

  it("expands 'nn. 3 e 4 del 1990', multi-year lists, ranges, and 'dello stesso anno'", () => {
    const text =
      "Vedi sentenze nn. 3 e 4 del 1990; sentenze nn. 1, 2 e 3 del 1990 e n. 4 del 1991; " +
      "ordinanze nn. 10-12 del 2005 e n. 15 dello stesso anno.";
    const citations = extractItalianConstitutionalCitations(
      [{ index: 0, text }],
      {
        decisionYear: 2020,
      },
    );

    expect(citations.map((c) => [c.identifierValue, c.printedKind])).toEqual([
      ["ECLI:IT:COST:1990:3", "S"],
      ["ECLI:IT:COST:1990:4", "S"],
      ["ECLI:IT:COST:1990:1", "S"],
      ["ECLI:IT:COST:1990:2", "S"],
      ["ECLI:IT:COST:1990:3", "S"],
      ["ECLI:IT:COST:1991:4", "S"],
      ["ECLI:IT:COST:2005:10", "O"],
      ["ECLI:IT:COST:2005:11", "O"],
      ["ECLI:IT:COST:2005:12", "O"],
      ["ECLI:IT:COST:2005:15", "O"],
    ]);

    for (const c of citations) {
      expect(text.slice(c.start, c.end)).toBe(c.citationText);
    }
  });

  it("preserves printedKind when the cited kind differs from the held decision kind", () => {
    const text = "Questa Corte ha già deciso con ordinanza n. 10 del 1980.";
    const [citation] = extractItalianConstitutionalCitations(
      [{ index: 0, text }],
      {
        decisionYear: 2020,
      },
    );

    expect(citation?.identifierValue).toBe("ECLI:IT:COST:1980:10");
    expect(citation?.printedKind).toBe("O");
    expect(citation?.citedDecisionTypeHint).toBe("order");
    expect(citation?.citationText).toBe("n. 10 del 1980");
  });

  it("excludes self-citations and future-year citations and counts them in stats", () => {
    const stats = emptyStats();
    const text =
      "Vedi sentenza n. 10 del 2010, sentenza n. 50 del 2015 e sentenza n. 7 del 2016.";
    const citations = extractItalianConstitutionalCitations(
      [{ index: 0, text }],
      {
        decisionYear: 2015,
        decisionNumber: 50,
        stats,
      },
    );

    expect(citations.map((c) => c.identifierValue)).toEqual([
      "ECLI:IT:COST:2010:10",
    ]);
    expect(stats.extracted).toBe(1);
    expect(stats.skippedSelf).toBe(1);
    expect(stats.skippedFuture).toBe(1);
  });

  it("emits no link and increments skippedUnclear when year is missing, pre-1956, or range exceeds 20", () => {
    const stats = emptyStats();
    const text =
      "Vedi sentenza n. 42 senza indicazione; sentenza n. 10 del 1950; ordinanze nn. 1-50 del 2000.";
    const citations = extractItalianConstitutionalCitations(
      [{ index: 0, text }],
      {
        decisionYear: 2020,
        stats,
      },
    );

    expect(citations).toEqual([]);
    expect(stats.skippedUnclear).toBeGreaterThanOrEqual(3);
  });

  it("rejects Corte di cassazione, TAR, Consiglio di Stato, and EU/ECHR court citations", () => {
    const cases = [
      "La Corte di cassazione, con sentenza n. 10 del 1980, ha affermato il principio.",
      "Come ritenuto nella sentenza n. 10 del 1980 della Corte di cassazione.",
      "Cass., sez. un., sentenza n. 1234 del 2005 e sentenza n. 5 del 1990.",
      "Con sentenza n. 5 del 1990 del T.A.R. Lazio è stato annullato il provvedimento.",
      "Il Tribunale amministrativo regionale, con ordinanza n. 120 del 2008, ha sospeso l'atto.",
      "Il Consiglio di Stato, sez. IV, con sentenza n. 300 del 2001 ha respinto l'appello.",
      "La Corte di giustizia dell'Unione europea, nella sentenza n. 10 del 2015, ha chiarito la portata.",
      "Come statuito dalla Corte europea dei diritti dell'uomo nella sentenza 20 marzo 2009, n. 1234.",
    ];

    for (const text of cases) {
      const stats = emptyStats();
      const citations = extractItalianConstitutionalCitations(
        [{ index: 0, text }],
        {
          decisionYear: 2025,
          stats,
        },
      );
      expect(citations).toEqual([]);
      expect(stats.rejectedNonCc).toBeGreaterThanOrEqual(1);
    }
  });

  it("rejects referring orders (r.o.) and statute numbers while keeping Constitutional Court precedents in the same paragraph", () => {
    const text =
      "Il giudice rimettente, con ordinanza iscritta al n. 45 del registro ordinanze 2005 " +
      "(ordinanza n. 45 del 2005, emessa il 10 gennaio 2005), censura la legge n. 241 del 1990 " +
      "richiamando la sentenza n. 10 del 1980 della Corte di cassazione; tuttavia questa Corte, " +
      "con sentenza n. 20 del 1985, ha già risolto la questione.";
    const citations = extractItalianConstitutionalCitations(
      [{ index: 0, text }],
      {
        decisionYear: 2020,
      },
    );

    expect(citations.map((c) => c.identifierValue)).toEqual([
      "ECLI:IT:COST:1985:20",
    ]);
  });

  it("handles a 50,000-character pathological line without runaway regex backtracking", () => {
    const repeated =
      "sentenza di questa Corte n. 1, 2, 3, ordinanza di rimessione, cfr. tra le altre, ";
    const pathological = repeated.repeat(650);
    expect(pathological.length).toBeGreaterThan(50_000);

    const stats = emptyStats();
    const citations = extractItalianConstitutionalCitations(
      [{ index: 0, text: pathological }],
      {
        decisionYear: 2025,
        stats,
      },
    );

    expect(citations).toEqual([]);
    expect(stats.skippedUnclear).toBe(650 * 3);
  });

  it("excludes own-register groups, docket calendars, and foreign-court referrals while preserving explicit CC precedents on coincident numbers", () => {
    // 1987:7:S — plural own-register group "ai nn. 160 e 161 del registro ordinanze 1986"
    const s1987_7 =
      "iscritte al n. 316 del registro ordinanze 1985 e ai nn. 160 e 161 del registro ordinanze 1986.\n" +
      "Il Tribunale di Frosinone, con le ordinanze nn. 160/1986 e 161/1986, solleva la questione; " +
      "tuttavia questa Corte, con l'ordinanza n. 161 del 1986, si era già pronunciata in materia tributaria.";
    expect(
      extractItalianConstitutionalCitations([{ index: 0, text: s1987_7 }], {
        decisionYear: 1987,
        decisionNumber: 7,
      }).map((c) => `${c.identifierValue}@${c.start}`),
    ).toEqual([
      `ECLI:IT:COST:1986:161@${s1987_7.lastIndexOf("n. 161 del 1986")}`,
    ]);

    // 1980:145:O — rescheduling hearing calendar ("Udienza ... - Ordinanze ...")
    const o1980_145 =
      "che a tale data non era stata ancora adottata la decisione sui seguenti procedimenti:\n" +
      "1) Udienza 10 ottobre 1979:\n" +
      "- Ordinanza 166/78;\n" +
      "Giudice relatore prof. Guglielmo Roehrssen.\n" +
      "2) Udienza 5 dicembre 1979:\n" +
      "- Ordinanze 491, 537, 543, 561, 613/78, 37, 216, 361; 392, 400, 522/79;\n" +
      "- Ordinanze 644/78, 481, 508/79;\n" +
      "Giudice relatore prof. Alberto Malagugini.";
    expect(
      extractItalianConstitutionalCitations([{ index: 0, text: o1980_145 }], {
        decisionYear: 1980,
        decisionNumber: 145,
      }),
    ).toEqual([]);

    // 1981:102:S — Tribunale di Genova and Cassazione referrals
    const s1981_102 =
      "iscritte ai nn. 206 e 667 del registro ordinanze 1976, al n. 357 del registro ordinanze 1977 " +
      "e ai nn. 450 e 513 del registro ordinanze 1978.\n" +
      "o come le ordinanze nn. 206/76 e 357/77 e, rispettivamente, 513 del 1978, le quali denunciano...\n" +
      "negli atti relativi ai procedimenti conseguiti alle ordinanze 667/1976 e 450/1978.";
    expect(
      extractItalianConstitutionalCitations([{ index: 0, text: s1981_102 }], {
        decisionYear: 1981,
        decisionNumber: 102,
      }),
    ).toEqual([]);

    // 2010:50:S (Cassazione), 2008:7:O (TAR), 1986:270:S (TAR/CdS), 1987:40:O (CdS)
    const otherCourtReferrals = [
      "promossi dalla Corte di cassazione, con due ordinanze del 30 gennaio 2009, iscritte ai nn. 155 e 156 del registro ordinanze 2009.\n" +
        "Le ordinanze nn. 155 e 156 del 2009 sollevano la questione.",
      "promossi con una ordinanza dal Tribunale amministrativo regionale delle Marche, iscritte ai nn. 405, 406 e 461 del registro ordinanze 2007.\n" +
        "L'ordinanza n. 461 del 2007 denuncia l'art. 1.",
      "dal Consiglio di Stato - Sez. IV - (ord. n. 725/1982) nel giudizio vertente; " +
        "iscritte ai nn. 69, 162, 201 del registro ordinanze 1986; " +
        "le ordinanze nn. 162 e 201 del 1986 del TAR Lombardia.",
      "confermata dal Consiglio di Stato con ordinanza 8 novembre 1985 n. 555/85 (determinazione della data di chiusura).",
    ];
    for (const text of otherCourtReferrals) {
      expect(
        extractItalianConstitutionalCitations([{ index: 0, text }], {
          decisionYear: 2011,
        }),
      ).toEqual([]);
    }
  });

  it("recovers 1971:183:O holding citation after referring court name 'tribunale di Marsala'", () => {
    const text =
      "dichiara la manifesta infondatezza della questione di legittimità costituzionale dell'art. 76, " +
      "proposta con ordinanza 16 febbraio 1971 del tribunale di Marsala e già dichiarata non fondata " +
      "con la sentenza n. 3 del 12 gennaio 1971.";
    expect(
      extractItalianConstitutionalCitations([{ index: 0, text }], {
        decisionYear: 1971,
        decisionNumber: 183,
      }).map((c) => c.identifierValue),
    ).toEqual(["ECLI:IT:COST:1971:3"]);
  });

  it(
    "scales linearly on repeated yearless 'sentenza 1, ' chains",
    () => {
      const stats = emptyStats();
      const input = `${"sentenza 1, ".repeat(4000)}x`;
      const out = extractItalianConstitutionalCitations(
        [{ index: 0, text: input }],
        { stats },
      );
      expect(out).toEqual([]);
      expect(stats.skippedUnclear).toBe(4000);
    },
    { timeout: 1000 },
  );
});
