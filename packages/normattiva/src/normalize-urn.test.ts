import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { toOpenDataUrn } from "./normalize-urn.js";
import { parseUrn } from "./urn.js";

// Each pair is a normattiva.it link spelling, as printed inside article HTML
// the API returned, and the spelling the API resolved. The left
// side returned 400 or 404 from `/atto/dettaglio-atto-urn`.
const LIVE_REWRITES = [
  [
    "urn:nir:stato:codice.civile:1942-03-16;262~art1355",
    "urn:nir:stato:regio.decreto:1942-03-16;262:2~art1355",
  ],
  [
    "urn:nir:presidente.repubblica:codice.procedura.penale:1988-09-22;447",
    "urn:nir:stato:decreto.del.presidente.della.repubblica:1988-09-22;447",
  ],
  [
    "urn:nir:presidente.repubblica:decreto:1987-05-20;270~art119",
    "urn:nir:stato:decreto.del.presidente.della.repubblica:1987-05-20;270~art119",
  ],
  [
    "urn:nir:presidente.consiglio:decreto:2023-10-30;174",
    "urn:nir:stato:decreto.del.presidente.del.consiglio.dei.ministri:2023-10-30;174",
  ],
  [
    "urn:nir:ministero.sviluppo.economico:decreto:2017-04-07;101~art3-com8bis-letb",
    "urn:nir:stato:decreto:2017-04-07;101~art3",
  ],
  [
    "urn:nir:stato:legge:1978-12-23;833~art30-com3",
    "urn:nir:stato:legge:1978-12-23;833~art30",
  ],
] as const;

const ESTREMI = [
  "1942-03-16;262",
  "1930-10-19;1398",
  "1988-09-22;447",
  "2002;231",
] as const;

const selectorsArb = fc.tuple(
  fc.constantFrom("", ":1", ":2"),
  fc.constantFrom("", "~art1", "~art2645bis", "~art2-com3-letb"),
  fc.constantFrom("", "@originale", "!vig=2020-01-01"),
);

const spellingsArb = (urn: string) =>
  fc.constantFrom(urn, urn.toUpperCase(), ` ${urn} `);

// Issuer spellings with one reading in the OpenData grammar; the c.p.p.
// alias is paired with its own act, the only estremi it names.
const rewritableUrnArb = fc
  .oneof(
    fc.tuple(
      fc.constantFrom(
        "stato:legge",
        "stato:decreto-legge",
        "stato:codice.civile",
        "stato:codice.penale",
        "presidente.repubblica:decreto",
        "presidente.consiglio.ministri:decreto",
        "ministero.giustizia:decreto",
      ),
      fc.constantFrom(...ESTREMI),
    ),
    fc.constant([
      "presidente.repubblica:codice.procedura.penale",
      "1988-09-22;447",
    ] as const),
  )
  .chain(([issuer, estremi]) =>
    selectorsArb.map(
      (selectors) => `urn:nir:${issuer}:${estremi}${selectors.join("")}`,
    ),
  )
  .chain(spellingsArb);

// Adds issuers the API has no reading for; they must pass through unchanged.
const urnArb = fc.oneof(
  rewritableUrnArb,
  fc
    .tuple(
      fc.constantFrom(
        "regione.lombardia:legge",
        "presidente.repubblica:codice.procedura.penale",
      ),
      fc.constantFrom(...ESTREMI),
      selectorsArb,
    )
    .map(
      ([issuer, estremi, selectors]) =>
        `urn:nir:${issuer}:${estremi}${selectors.join("")}`,
    )
    .chain(spellingsArb),
);

describe("toOpenDataUrn", () => {
  test("rewrites the normattiva.it spellings the API rejected", () => {
    for (const [link, resolved] of LIVE_REWRITES) {
      expect(toOpenDataUrn(link)).toBe(resolved);
    }
  });

  test("normattiva.normalize-urn: toOpenDataUrn is idempotent", async () => {
    await assertProperty(
      "normattiva.normalize-urn: toOpenDataUrn is idempotent",
      fc.property(urnArb, (urn) => {
        const once = toOpenDataUrn(urn);
        expect(toOpenDataUrn(once)).toBe(once);
      }),
      { numRuns: 300 },
    );
  });

  test("normattiva.normalize-urn: a rewritten URN has no sub-article selector and a stato authority", async () => {
    await assertProperty(
      "normattiva.normalize-urn: a rewritten URN has no sub-article selector and a stato authority",
      fc.property(rewritableUrnArb, (urn) => {
        const parts = parseUrn(toOpenDataUrn(urn));
        expect(parts).not.toBeNull();
        expect(parts?.subArticle).toBeNull();
        expect(parts?.autorita).toBe("stato");
      }),
      { numRuns: 300 },
    );
  });

  test("passes a URN it cannot parse through for the API to reject", () => {
    expect(toOpenDataUrn(" urn:nir:stato:legge ")).toBe("urn:nir:stato:legge");
  });
});
