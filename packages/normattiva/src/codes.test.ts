import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  buildCodeArticleUrn,
  getItalianCode,
  ITALIAN_CODE_IDS,
  suggestCodeTargetsForUrn,
} from "./codes.js";
import type { ItalianCodeId } from "./codes.js";
import { toOpenDataUrn } from "./normalize-urn.js";
import { buildActUrn, denominazioneToUrnType, parseUrn } from "./urn.js";

const articleArb = fc
  .tuple(
    fc.integer({ min: 1, max: 2999 }),
    fc.constantFrom("", "-bis", " ter", "quater"),
  )
  .map(([number, suffix]) => `${String(number)}${suffix}`);

const codeArticleUrn = (code: ItalianCodeId, articolo: string): string => {
  const built = buildCodeArticleUrn({ code, articolo });
  return built.type === "urn" ? built.urn : `invalid: ${built.message}`;
};

describe("Italian code table", () => {
  test("resolves the citations verified against the live API", () => {
    expect(codeArticleUrn("codice-civile", "1751")).toBe(
      "urn:nir:stato:regio.decreto:1942-03-16;262:2~art1751",
    );
    expect(codeArticleUrn("codice-procedura-civile", "633")).toBe(
      "urn:nir:stato:regio.decreto:1940-10-28;1443:1~art633",
    );
    expect(codeArticleUrn("codice-procedura-civile", "642")).toBe(
      "urn:nir:stato:regio.decreto:1940-10-28;1443:1~art642",
    );
    expect(codeArticleUrn("codice-penale", "640")).toBe(
      "urn:nir:stato:regio.decreto:1930-10-19;1398:1~art640",
    );
    expect(codeArticleUrn("codice-procedura-penale", "415-bis")).toBe(
      "urn:nir:stato:decreto.del.presidente.della.repubblica:1988-09-22;447~art415bis",
    );
    expect(codeArticleUrn("costituzione", "24")).toBe(
      "urn:nir:stato:costituzione:1947-12-27~art24",
    );
  });

  test("normattiva.codes: every code builds a URN into its own act and annex", async () => {
    await assertProperty(
      "normattiva.codes: every code builds a URN into its own act and annex",
      fc.property(
        fc.constantFrom(...ITALIAN_CODE_IDS),
        articleArb,
        (code, articolo) => {
          const { act, allegato } = getItalianCode(code);
          const urn = codeArticleUrn(code, articolo);
          expect(parseUrn(urn)).toMatchObject({
            autorita: "stato",
            tipo: denominazioneToUrnType(act.denominazioneAtto),
            date: act.date,
            numero: act.numero ?? null,
            allegato: allegato ?? null,
          });
          expect(toOpenDataUrn(urn)).toBe(urn);
        },
      ),
      { numRuns: 200 },
    );
  });

  test("normattiva.codes: an annex code is suggested for its enacting act's URN", async () => {
    await assertProperty(
      "normattiva.codes: an annex code is suggested for its enacting act's URN",
      fc.property(
        fc.constantFrom(
          ...ITALIAN_CODE_IDS.filter(
            (code) => getItalianCode(code).allegato !== undefined,
          ),
        ),
        articleArb,
        (code, articolo) => {
          const { act } = getItalianCode(code);
          const decree = buildActUrn({ ...act, articolo });
          expect(decree.type).toBe("urn");
          if (decree.type !== "urn") {
            return;
          }
          expect(suggestCodeTargetsForUrn(decree.urn)).toContainEqual({
            code,
            articolo: parseUrn(decree.urn)?.articolo ?? null,
          });
          expect(
            suggestCodeTargetsForUrn(codeArticleUrn(code, articolo)),
          ).toEqual([]);
        },
      ),
      { numRuns: 100 },
    );
  });

  test("normattiva.codes: a normattiva.it code link rewrites to the code's URN", async () => {
    const aliased = ITALIAN_CODE_IDS.flatMap((code) => {
      const { websiteAlias } = getItalianCode(code);
      return websiteAlias === undefined ? [] : [{ code, websiteAlias }];
    });
    expect(aliased.length).toBeGreaterThan(0);
    await assertProperty(
      "normattiva.codes: a normattiva.it code link rewrites to the code's URN",
      fc.property(
        fc.constantFrom(...aliased),
        articleArb,
        ({ code, websiteAlias }, articolo) => {
          const { act } = getItalianCode(code);
          const expected = codeArticleUrn(code, articolo);
          const selector = expected.slice(expected.indexOf("~"));
          const link = `urn:nir:${websiteAlias}:${act.date};${act.numero ?? ""}${selector}-com2`;
          expect(toOpenDataUrn(link)).toBe(expected);
        },
      ),
      { numRuns: 100 },
    );
  });

  test("no abbreviation names two codes", () => {
    const abbreviations = ITALIAN_CODE_IDS.flatMap(
      (code) => getItalianCode(code).abbreviations,
    );
    expect(new Set(abbreviations).size).toBe(abbreviations.length);
  });
});
