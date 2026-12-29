import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  buildActUrn,
  denominazioneToUrnType,
  formatUrn,
  normalizeArticle,
  parseUrn,
  validateIsoDate,
  validateUrn,
} from "./urn.js";

// The URN grammar the API resolves, written out strictly: every URN the
// package builds must be a sentence of it.
const OPEN_DATA_URN_GRAMMAR =
  /^urn:nir:stato:[a-z]+(?:\.[a-z]+)*:\d{4}(?:-\d{2}-\d{2})?(?:;[0-9a-z]+)?(?:(?::\d+)?~art\d+[a-z]*)?(?:@originale|!vig=\d{4}-\d{2}-\d{2})?$/u;

// Denominations from `/tipologiche/denominazione-atto`, with the token the
// live API resolved for each.
const VERIFIED_TOKENS = {
  COSTITUZIONE: "costituzione",
  LEGGE: "legge",
  "LEGGE COSTITUZIONALE": "legge.costituzionale",
  DECRETO: "decreto",
  "DECRETO-LEGGE": "decreto.legge",
  "DECRETO LEGISLATIVO": "decreto.legislativo",
  "DECRETO MINISTERIALE": "decreto.ministeriale",
  "DECRETO DEL PRESIDENTE DELLA REPUBBLICA":
    "decreto.del.presidente.della.repubblica",
  "DECRETO DEL PRESIDENTE DEL CONSIGLIO DEI MINISTRI":
    "decreto.del.presidente.del.consiglio.dei.ministri",
  "DECRETO LEGISLATIVO LUOGOTENENZIALE": "decreto.legislativo.luogotenenziale",
  "REGIO DECRETO": "regio.decreto",
  "REGIO DECRETO LEGISLATIVO": "regio.decreto.legislativo",
} as const;

const LATIN_SUFFIXES = [
  "bis",
  "ter",
  "quater",
  "quinquies",
  "sexies",
  "septies",
  "octies",
  "novies",
  "decies",
] as const;

const denominazioneArb = fc
  .array(fc.constantFrom("decreto", "legge", "del", "regio", "presidente"), {
    minLength: 1,
    maxLength: 5,
  })
  .chain((words) =>
    fc
      .array(fc.constantFrom(" ", "-", "  ", " - "), {
        minLength: words.length - 1,
        maxLength: words.length - 1,
      })
      .map((separators) =>
        words
          .map((word, index) => `${separators[index - 1] ?? ""}${word}`)
          .join(""),
      ),
  )
  .chain((text) => fc.constantFrom(text, text.toUpperCase()));

const pad = (value: number): string => String(value).padStart(2, "0");

const isoDateArb = fc
  .tuple(
    fc.integer({ min: 1861, max: 2099 }),
    fc.integer({ min: 1, max: 12 }),
    fc.integer({ min: 1, max: 28 }),
  )
  .map(([year, month, day]) => `${String(year)}-${pad(month)}-${pad(day)}`);

const articleArb = fc.record({
  number: fc.integer({ min: 1, max: 9999 }),
  suffix: fc.constantFrom("", ...LATIN_SUFFIXES),
});

describe("act-type tokens", () => {
  test("match every token the live API resolved", () => {
    for (const [denominazione, token] of Object.entries(VERIFIED_TOKENS)) {
      expect(denominazioneToUrnType(denominazione)).toBe(token);
    }
  });

  test("normattiva.urn: an act-type token is a fixed point of its own mapping", async () => {
    await assertProperty(
      "normattiva.urn: an act-type token is a fixed point of its own mapping",
      fc.property(denominazioneArb, (denominazione) => {
        const token = denominazioneToUrnType(denominazione);
        expect(token).toMatch(/^[a-z]+(?:\.[a-z]+)*$/u);
        expect(denominazioneToUrnType(token)).toBe(token);
      }),
      { numRuns: 200 },
    );
  });
});

describe("article numbers", () => {
  test("normattiva.urn: every citation spelling of one article normalizes alike", async () => {
    await assertProperty(
      "normattiva.urn: every citation spelling of one article normalizes alike",
      fc.property(
        articleArb,
        fc.constantFrom("", "art. ", "Art. ", "art ", "articolo ", "ART."),
        fc.constantFrom("", "-", " ", " - "),
        fc.boolean(),
        ({ number, suffix }, prefix, separator, upper) => {
          const cited = `${prefix}${String(number)}${suffix === "" ? "" : `${separator}${suffix}`}`;
          expect(normalizeArticle(upper ? cited.toUpperCase() : cited)).toBe(
            `${String(number)}${suffix}`,
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  test("rejects what is not an article number", () => {
    for (const input of ["", "art.", "comma 2", "1751 c.c.", "2645-bis-1"]) {
      expect(normalizeArticle(input)).toBeNull();
    }
  });
});

describe("buildActUrn", () => {
  test("normattiva.urn: a built URN is a sentence of the OpenData grammar and parses back", async () => {
    await assertProperty(
      "normattiva.urn: a built URN is a sentence of the OpenData grammar and parses back",
      fc.property(
        fc.constantFrom(...Object.keys(VERIFIED_TOKENS)),
        fc.oneof(
          isoDateArb,
          isoDateArb.map((date) => date.slice(0, 4)),
        ),
        fc.integer({ min: 1, max: 99_999 }),
        fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined }),
        articleArb,
        fc.option(isoDateArb, { nil: undefined }),
        (denominazioneAtto, date, numero, allegato, article, vigenza) => {
          const articolo = `${String(article.number)}${article.suffix}`;
          const built = buildActUrn({
            denominazioneAtto,
            date,
            numero: String(numero),
            allegato,
            articolo,
            vigenza,
          });
          expect(built.type).toBe("urn");
          if (built.type !== "urn") {
            return;
          }
          expect(built.urn).toMatch(OPEN_DATA_URN_GRAMMAR);
          expect(parseUrn(built.urn)).toEqual({
            autorita: "stato",
            tipo: denominazioneToUrnType(denominazioneAtto),
            date,
            numero: String(numero),
            allegato: allegato ?? null,
            articolo,
            subArticle: null,
            versione: vigenza === undefined ? null : `!vig=${vigenza}`,
          });
        },
      ),
      { numRuns: 300 },
    );
  });

  test("names the field the API would reject", () => {
    const base = {
      denominazioneAtto: "REGIO DECRETO",
      date: "1942-03-16",
      numero: "262",
    };
    expect(buildActUrn({ ...base, allegato: 2 })).toMatchObject({
      type: "invalid",
      field: "allegato",
    });
    expect(buildActUrn({ ...base, date: "16/03/1942" })).toMatchObject({
      type: "invalid",
      field: "date",
    });
    expect(buildActUrn({ ...base, articolo: "comma 2" })).toMatchObject({
      type: "invalid",
      field: "articolo",
    });
    expect(buildActUrn({ ...base, vigenza: "2026" })).toMatchObject({
      type: "invalid",
      field: "vigenza",
    });
  });

  test("omits the number for the Costituzione", () => {
    expect(
      buildActUrn({
        denominazioneAtto: "COSTITUZIONE",
        date: "1947-12-27",
        articolo: "24",
      }),
    ).toEqual({
      type: "urn",
      urn: "urn:nir:stato:costituzione:1947-12-27~art24",
    });
  });
});

describe("parseUrn / formatUrn", () => {
  test("normattiva.urn: parseUrn and formatUrn round-trip", async () => {
    await assertProperty(
      "normattiva.urn: parseUrn and formatUrn round-trip",
      fc.property(
        fc.constantFrom(
          "stato:legge",
          "stato:codice.civile",
          "presidente.repubblica:decreto",
          "ministero.sviluppo.economico:decreto",
        ),
        isoDateArb,
        fc.option(fc.integer({ min: 1, max: 9999 }), { nil: null }),
        fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }),
        fc.option(articleArb, { nil: null }),
        fc.constantFrom("", "-com3", "-com8bis-letb", "-com1-leta-num2"),
        fc.constantFrom("", "@originale", "!vig=2020-01-01"),
        (authorityAndTipo, date, numero, allegato, article, sub, versione) => {
          const numeroPart = numero === null ? "" : `;${String(numero)}`;
          const allegatoPart = allegato === null ? "" : `:${String(allegato)}`;
          const articlePart =
            article === null
              ? ""
              : `~art${String(article.number)}${article.suffix}${sub}`;
          const urn = `urn:nir:${authorityAndTipo}:${date}${numeroPart}${allegatoPart}${articlePart}${versione}`;
          const parts = parseUrn(urn);
          expect(parts).not.toBeNull();
          if (parts !== null) {
            expect(formatUrn(parts)).toBe(urn);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("validateUrn / validateIsoDate", () => {
  test("accepts NIR URNs with annex, article and version selectors", () => {
    expect(validateUrn("urn:nir:stato:legge:2001-12-28;448")).toBe(true);
    expect(
      validateUrn(
        "urn:nir:stato:regio.decreto:1942-03-16;262:2~art1751@originale",
      ),
    ).toBe(true);
    expect(validateUrn("https://example.com")).toBe(false);
    expect(validateUrn("legge 448/2001")).toBe(false);
    expect(validateUrn("urn:nir:stato:legge:any.text-in.the=alphabet")).toBe(
      false,
    );
  });

  test("accepts calendar dates only", () => {
    expect(validateIsoDate("2001-12-28")).toBe(true);
    expect(validateIsoDate("2024-02-29")).toBe(true);
    expect(validateIsoDate("2023-02-29")).toBe(false);
    expect(validateIsoDate("1900-02-29")).toBe(false);
    expect(validateIsoDate("2001-04-31")).toBe(false);
    expect(validateIsoDate("2001-13-01")).toBe(false);
    expect(validateIsoDate("20011228")).toBe(false);
  });

  test("normattiva.urn: validateIsoDate accepts every day up to the 28th", async () => {
    await assertProperty(
      "normattiva.urn: validateIsoDate accepts every day up to the 28th",
      fc.property(isoDateArb, (date) => {
        expect(validateIsoDate(date)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });
});
