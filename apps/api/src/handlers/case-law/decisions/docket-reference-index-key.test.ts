import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { DECISION_DOCKET_GRAMMARS } from "@stll/api-contract/decision-docket-grammar";
import {
  DECISION_DOCKET_IDENTITY_FIXTURES,
  DOCKET_IDENTITY_FIXTURE_NUMBER_MAX,
  DOCKET_IDENTITY_PART_NUMERAL,
  docketReaderEntryArbitrary,
} from "@stll/api-contract/decision-docket-identity.fixtures";
import {
  attachmentYearAlternative,
  decisionDocketFamilySpellings,
  decisionDocketTailSpellings,
  docketFamilyKeysToRead,
} from "@stll/api-contract/decision-docket-reference";
import {
  type DecisionIdentifierIntent,
  exactDecisionMatches,
  parseDecisionQuery,
  storedDecisionReferenceIntent,
} from "@stll/api-contract/decision-query-intent";
import { normalizeUsDocketKeys } from "@stll/legal-ast/decision-docket-list";
import {
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
} from "@stll/legal-ast/decision-identifier";
import { assertProperty, propertyConfig } from "@stll/property-testing";

import { createMockDatabase } from "@/api/db/sql-client";
import {
  decisionIdentityLocatorOf,
  decisionIdentityReadKeys,
  decisionIdsNamedBy,
  docketFamilyCitationKeys,
  docketFamilyKeyToRead,
} from "@/api/handlers/case-law/decisions/lookup-by-identity";
import {
  citationKeyOf,
  normalizeDecisionIdentifierIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";

/**
 * The parser-to-index invariant: whatever spelling a reader types, the docket
 * family the query parser reads is keyed, by the function that writes the
 * stored `citation_key`, exactly as the docket the court filed. A second
 * normalisation on either side would let one of them drift, and the lookup
 * would silently miss the decision while the text index still ranked its
 * citers.
 */

const CZE = { grammar: DECISION_DOCKET_GRAMMARS.CZE } as const;

type Docket = {
  readonly senate: number;
  readonly registry: string;
  readonly number: number;
  readonly year: number;
};

const docketArbitrary: fc.Arbitrary<Docket> = fc.record({
  senate: fc.integer({ min: 1, max: 99 }),
  registry: fc.constantFrom(
    "Cdo",
    "Tdo",
    "Afs",
    "As",
    "Azs",
    "Ads",
    "Odo",
    "NSČR",
    "Cmo",
    "A",
  ),
  number: fc.integer({ min: 1, max: 99_999 }),
  year: fc.integer({ min: 1993, max: 2030 }),
});

/** The docket as the court files it, and so as ingestion stores it. */
const filed = ({ number, registry, senate, year }: Docket): string =>
  `${String(senate)} ${registry} ${String(number)}/${String(year)}`;

/** A reader's spelling of the docket, with or without a sheet after it. */
const readerSpelling = (docket: Docket) =>
  fc
    .record({
      prefix: fc.constantFrom("", "sp. zn. ", "č. j. ", "čj. ", "č. k. "),
      senateGap: fc.constantFrom(" ", "", " "),
      numberGap: fc.constantFrom(" ", ""),
      slash: fc.constantFrom("/", " / "),
      sheet: fc.option(fc.integer({ min: 1, max: 9999 }), { nil: null }),
      dash: fc.constantFrom("-", "–", "—", " - ", " – "),
      lower: fc.boolean(),
    })
    .map(
      ({ dash, lower, numberGap, prefix, senateGap, sheet, slash }) =>
        `${prefix}${String(docket.senate)}${senateGap}${lower ? docket.registry.toLowerCase() : docket.registry}${numberGap}${String(docket.number)}${slash}${String(docket.year)}${sheet === null ? "" : `${dash}${String(sheet)}`}`,
    );

/** The stored `citation_key` of a docket, which every docket here has. */
const keyOf = (docket: string): string =>
  citationKeyOf(docket) ?? panic(`No citation key for ${docket}`);

const expectedUnscopedKeys = (intent: DecisionIdentifierIntent): string[] => {
  const family =
    intent.kind === "docket"
      ? [
          ...decisionDocketFamilySpellings(
            intent.family,
            undefined,
            "every_case",
          ).flatMap((spelling) =>
            [spelling, ...decisionDocketTailSpellings(spelling)].map(keyOf),
          ),
          ...normalizeUsDocketKeys(intent.family, "reference"),
        ]
      : [];
  return [
    ...new Set([
      keyOf(intent.value),
      ...family,
      ...normalizeUsDocketKeys(intent.value, "reference"),
    ]),
  ];
};

const familyOf = (entry: string) => {
  const intent = parseDecisionQuery(entry, CZE);
  return intent.type === "identifier" && intent.kind === "docket"
    ? intent
    : panic(`Not a docket: ${entry}`);
};

const usDocketSpellings = [
  { number: "B734165", key: "b734165", published: "Tax Ct. Nos. B734165" },
  { number: "C05-8426", key: "c05-8426", published: "No. C05-8426 (CON)" },
] as const;

test("US docket locators read the stored key across labels, case and spacing", async () => {
  await assertProperty(
    "US docket locators read the stored key across labels, case and spacing",
    fc.property(
      fc.constantFrom(...usDocketSpellings),
      fc.constantFrom("", "No.", "Case No.", "Civil Action No."),
      fc.constantFrom(" ", "  ", "\t"),
      fc.boolean(),
      ({ number, key, published }, label, gap, upper) => {
        const type = DECISION_IDENTIFIER_TYPES.CASE_NUMBER;
        const printed = { type, value: published };
        const spelling = label === "" ? number : `${label}${gap}${number}`;
        const query = upper ? spelling.toUpperCase() : spelling.toLowerCase();
        const primary = decisionDocketColumns({
          caseNumber: published,
          caseNumberType: type,
          country: "USA",
        });
        expect(primary.caseNumber).toBe(published);
        expect(primary.citationKey).toBe(key);
        expect(normalizeDecisionIdentifierIn("USA", printed)).toBe(key);
        expect(normalizeUsDocketKeys(published)).toEqual([key]);
        expect(normalizeUsDocketKeys(query)).toEqual([key]);
        expect(normalizeUsDocketKeys(key)).toEqual([key]);

        const docket = parseDecisionQuery(query, {
          grammar: DECISION_DOCKET_GRAMMARS.USA,
        });
        const reference = storedDecisionReferenceIntent(query);
        const docketIntent =
          docket.type === "identifier" && docket.kind === "docket"
            ? docket
            : null;
        if (docketIntent === null && label !== "") {
          panic(`A labelled US docket must parse: ${query}`);
        }
        const intents =
          docketIntent === null ? [reference] : [docketIntent, reference];
        const hit = {
          country: "USA",
          caseNumber: "74-8637",
          ecli: null,
          identifiers: [printed],
        };
        const different = { ...hit, identifiers: [{ type, value: "B735196" }] };
        for (const intent of intents) {
          for (const country of [undefined, "USA"]) {
            const { identifierRows, ownColumn } = decisionIdentityReadKeys({
              country,
              locator: decisionIdentityLocatorOf(intent),
            });
            const keys =
              identifierRows.find((row) => row.type === type)?.keys ?? [];
            expect(keys).toContain(key);
            expect([...(ownColumn?.keys ?? [])]).toEqual([...keys]);
            if (country === "USA") {
              expect(keys).toEqual([key]);
            } else {
              expect(keys).toEqual(expectedUnscopedKeys(intent));
            }
          }
          expect(exactDecisionMatches(intent, [different, hit])).toEqual([hit]);
        }
      },
    ),
    {},
  );
});

test.each(["4 Tdo 1323/2020.", "36 Co 52,53/2023"])(
  "unscoped Czech %j retains its existing key",
  (value) => {
    const { identifierRows, ownColumn } = decisionIdentityReadKeys({
      country: undefined,
      locator: decisionIdentityLocatorOf(storedDecisionReferenceIntent(value)),
    });
    expect(
      identifierRows.find(({ type }) => type === "case-number")?.keys,
    ).toContain(keyOf(value));
    expect(ownColumn?.keys).toContain(keyOf(value));
    expect(ownColumn?.keys.length).toBeLessThanOrEqual(4);
  },
);

test("scoped US lookups keep the printed legacy key without expanding its spellings", () => {
  const value = "Tax Ct. Nos. C05-8426";
  const docket = parseDecisionQuery(value, {
    grammar: DECISION_DOCKET_GRAMMARS.USA,
  });
  if (docket.type !== "identifier" || docket.kind !== "docket") {
    panic("Labelled US docket did not parse");
  }
  for (const intent of [docket, storedDecisionReferenceIntent(value)]) {
    const locator = decisionIdentityLocatorOf(intent);
    const { identifierRows, ownColumn } = decisionIdentityReadKeys({
      country: undefined,
      locator,
    });
    const expected = expectedUnscopedKeys(intent);
    expect([...(ownColumn?.keys ?? [])]).toEqual(expected);
    expect(
      identifierRows.find(({ type }) => type === "case-number")?.keys,
    ).toEqual(expected);
    const tx = createMockDatabase();
    for (const country of [undefined, "USA"]) {
      const { params } = decisionIdsNamedBy({
        country,
        familyKey: docketFamilyKeyToRead({ country, locator }),
        locator,
        tx,
      }).toSQL();
      expect(params.length).toBeLessThanOrEqual(
        DECISION_IDENTIFIER_STORED_MAX_COUNT,
      );
      if (country === "USA") {
        const legacyKey = keyOf(value);
        expect(params).toContain(legacyKey);
        if (locator.kind === "docket") {
          expect(params.filter((param) => param === legacyKey)).toHaveLength(1);
        }
        expect(params).not.toContain(keyOf("No. C05-8426"));
      }
    }
  }
});

test("a scoped US part selector retrieves the canonical family and the exact printed docket", () => {
  const part = parseDecisionQuery("No. 74-8637 - II.", {
    grammar: DECISION_DOCKET_GRAMMARS.USA,
  });
  if (part.type !== "identifier" || part.kind !== "docket") {
    panic("Expected a labelled US docket selector");
  }
  const locator = decisionIdentityLocatorOf(part);
  const { identifierRows, ownColumn } = decisionIdentityReadKeys({
    country: "USA",
    locator,
  });
  expect(ownColumn?.keys).toContain("74-8637");
  expect(ownColumn?.keys).toContain("74-8637-ii");
  expect(
    identifierRows.find(({ type }) => type === "case-number")?.keys,
  ).toEqual(ownColumn?.keys);
  expect(docketFamilyKeyToRead({ country: "USA", locator })).toBeNull();
});

test("unscoped US range lookup adds its three keys alongside the existing key", () => {
  const value = "Nos. 74-82651 thru 74-82654";
  const { ownColumn } = decisionIdentityReadKeys({
    country: undefined,
    locator: decisionIdentityLocatorOf(storedDecisionReferenceIntent(value)),
  });
  expect(ownColumn?.keys).toEqual([
    keyOf(value),
    "74-82651 thru 74-82654",
    "74-82651",
    "74-82654",
  ]);
});

describe("the docket a query reads is keyed as the stored docket", () => {
  test("every reader spelling's family keys as the filed docket's citation key", async () => {
    await assertProperty(
      "every reader spelling's family keys as the filed docket's citation key",
      fc.property(
        docketArbitrary.chain((docket) =>
          readerSpelling(docket).map((entry) => ({ docket, entry })),
        ),
        ({ docket, entry }) => {
          const intent = familyOf(entry);
          const stored = keyOf(filed(docket));
          expect(docketFamilyCitationKeys(intent), entry).toContain(stored);
          expect(keyOf(intent.family), entry).toBe(stored);
        },
      ),
      {},
    );
  });

  test("a member stored with a part numeral is read under its file's keys", async () => {
    // A publisher's document with no key of its own keeps its tail on the
    // stored docket (`6 Tdo 1/2021- I.`); its key differs from the file's,
    // and the lookup reads it all the same.
    await assertProperty(
      "a member stored with a part numeral is read under its file's keys",
      fc.property(
        docketArbitrary,
        fc.constantFrom("- ", "-", " - ", " – ", "– ", "/", " / ", ", ", " ,"),
        fc.constantFrom("I", "II", "III", "IV", "IX", "XIV", "XXXIX"),
        fc.constantFrom("", "."),
        (docket, separator, numeral, dot) => {
          const stored = `${filed(docket)}${separator}${numeral}${dot}`;
          const key = keyOf(stored);
          expect(key).not.toBe(keyOf(filed(docket)));
          const bare = familyOf(filed(docket));
          expect(docketFamilyCitationKeys(bare), stored).toContain(key);
          // The stored spelling itself reads back as the same file.
          expect(familyOf(stored).family).toBe(filed(docket));
        },
      ),
      {},
    );
  });

  test("a member stored with its sheet is read under the key ingestion gave it", async () => {
    // However the stored docket spaces the dash, its key is whatever the
    // ingest key function makes of it; the lookup's spellings for the same
    // printed sheet are keyed by that same function.
    await assertProperty(
      "a member stored with its sheet is read under the key ingestion gave it",
      fc.property(
        docketArbitrary,
        fc.integer({ min: 1, max: 9999 }),
        fc.constantFrom("-", " - ", " -", "- ", " – ", "–"),
        (docket, sheet, dash) => {
          const stored = `${filed(docket)}${dash}${String(sheet)}`;
          const intent = familyOf(`${filed(docket)}-${String(sheet)}`);
          expect(docketFamilyCitationKeys(intent), stored).toContain(
            keyOf(stored),
          );
        },
      ),
      {},
    );
  });

  test("a sheet the reference prints adds the full file number, and only that", () => {
    const intent = familyOf("č. j. 4 As 50/2012 - 33");
    const keys = docketFamilyCitationKeys(intent);
    expect(keys).toContain(keyOf("4 As 50/2012 - 33"));
    expect(keys).toContain(keyOf("4 As 50/2012"));
    expect(keys).not.toContain(keyOf("4 As 50/2012 - 3"));
    expect(keys).not.toContain(keyOf("4 As 50/2012 - 333"));
    // No other file's key is ever read.
    for (const other of ["4 As 50/2013", "4 As 5/2012", "14 As 50/2012"]) {
      expect(keys).not.toContain(keyOf(other));
    }
  });
});

test("a reader entry's family keys as the filed docket, and its part as the stored sibling", async () => {
  // An entry with a part reads by the citation keys alone, never by the
  // case-file key, so its stored sibling is reached only when the family
  // keys exactly as the filed docket does.
  const part = DOCKET_IDENTITY_PART_NUMERAL;
  await assertProperty(
    "a reader entry's family keys as the filed docket, and its part as the stored sibling",
    fc.property(
      docketReaderEntryArbitrary,
      ({ entry, filed: stored, jurisdiction, partSibling }) => {
        const grammar = DECISION_DOCKET_GRAMMARS[jurisdiction];
        const label = `${jurisdiction}: ${entry}`;
        const familyIn = (text: string) => {
          const intent = parseDecisionQuery(text, { grammar });
          return intent.type === "identifier" && intent.kind === "docket"
            ? intent
            : panic(`Not a docket: ${jurisdiction}: ${text}`);
        };
        if (jurisdiction === "USA") {
          const { citationKey } = decisionDocketColumns({
            caseNumber: stored,
            caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            country: jurisdiction,
          });
          if (citationKey === null) {
            panic(`No citation key for ${stored}`);
          }
          expect(
            docketFamilyCitationKeys(familyIn(entry), jurisdiction),
            label,
          ).toEqual([citationKey]);
          expect(normalizeUsDocketKeys(`${stored} (${part})`), label).toEqual([
            citationKey,
          ]);
          return;
        }
        expect(keyOf(familyIn(entry).family), label).toBe(keyOf(stored));
        const withPart = familyIn(`${entry} - ${part}.`);
        expect(keyOf(withPart.family), label).toBe(keyOf(stored));
        // Pinned both ways: a declared gap that closes has to be
        // redeclared, and an undeclared one fails.
        const reached = docketFamilyCitationKeys(withPart).includes(
          keyOf(`${stored} - ${part}.`),
        );
        switch (partSibling.type) {
          case "keyed":
            expect(reached, label).toBe(true);
            break;
          case "apart":
            expect(reached, `${label}: ${partSibling.reason}`).toBe(false);
            break;
          default: {
            partSibling satisfies never;
            panic("Unhandled part sibling declaration");
          }
        }
      },
    ),
    propertyConfig(),
  );
});

describe.each(
  Object.values(DECISION_DOCKET_GRAMMARS).map(
    ({ jurisdiction }) => jurisdiction,
  ),
)(
  "a %s docket is read under the keys its file is stored with",
  (jurisdiction) => {
    const grammar = DECISION_DOCKET_GRAMMARS[jurisdiction];
    const fixture = DECISION_DOCKET_IDENTITY_FIXTURES[jurisdiction];
    const { sheet } = fixture;
    const n = DOCKET_IDENTITY_FIXTURE_NUMBER_MAX;
    const docket = fixture.filed(n);
    const part = DOCKET_IDENTITY_PART_NUMERAL;

    const familyIn = (entry: string) => {
      const intent = parseDecisionQuery(entry, { grammar });
      return intent.type === "identifier" && intent.kind === "docket"
        ? intent
        : panic(`Not a ${jurisdiction} docket: ${entry}`);
    };

    const keyIn = (value: string) =>
      jurisdiction === "USA"
        ? normalizeDecisionIdentifierIn(jurisdiction, {
            type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            value,
          })
        : keyOf(value);
    const keysIn = (intent: ReturnType<typeof familyIn>) =>
      docketFamilyCitationKeys(
        intent,
        jurisdiction === "USA" ? jurisdiction : undefined,
      );

    test("the filed docket is read under its own citation key", () => {
      expect(keysIn(familyIn(docket))).toContain(keyIn(docket));
    });

    test("every reader spelling is read under the filed docket's citation key", () => {
      for (const entry of fixture.readerSpellings(n)) {
        const intent = familyIn(entry);
        expect(keysIn(intent), entry).toContain(keyIn(docket));
        expect(keyIn(intent.family), entry).toBe(keyIn(docket));
      }
    });

    test("a member stored with a part numeral is read under its file's keys", () => {
      const keys = keysIn(familyIn(docket));
      if (jurisdiction === "USA") {
        const withSuffix = `${docket} (${part})`;
        expect(keyIn(withSuffix)).toBe(keyIn(docket));
        expect(keys).toEqual([keyIn(withSuffix)]);
        return;
      }
      for (const separator of ["- ", " - ", "/", ", "]) {
        const stored = `${docket}${separator}${part}.`;
        expect(keyOf(stored), stored).not.toBe(keyOf(docket));
        expect(keys, stored).toContain(keyOf(stored));
      }
    });

    if (sheet.type === "supported") {
      test("a member stored with its sheet is read under its own key, and no other sheet's", () => {
        const keys = docketFamilyCitationKeys(
          familyIn(`${docket}-${sheet.held}`),
        );
        expect(keys).toContain(keyOf(docket));
        for (const dash of ["-", " - ", " – "]) {
          const stored = `${docket}${dash}${sheet.held}`;
          expect(keys, stored).toContain(keyOf(stored));
        }
        expect(keys).not.toContain(keyOf(`${docket} - ${sheet.unheld}`));
        expect(keys).not.toContain(keyOf(fixture.filed(n + 1)));
      });
    }
  },
);

test("an unscoped docket is also read under the spellings its own grammar names", () => {
  // Read without a country, a Czech docket is still the Czech grammar's: its
  // absent-senate zero spelling is read as a scoped read reads it.
  const locator = {
    family: "Ts 42/2003",
    selector: { kind: "none" },
    docketJurisdiction: "CZE",
  } as const;
  expect(docketFamilyCitationKeys(locator)).toContain(keyOf("0 Ts 42/2003"));
  expect(docketFamilyCitationKeys(locator)).toEqual(
    expect.arrayContaining(docketFamilyCitationKeys(locator, "CZE")),
  );
  // A locator no grammar read keeps the unscoped keys alone.
  const { docketJurisdiction: _, ...unread } = locator;
  expect(docketFamilyCitationKeys(unread)).not.toContain(keyOf("0 Ts 42/2003"));
});

test("attachment year alternatives reach the opposite stored key only for Czech docket years", async () => {
  await assertProperty(
    "attachment year alternatives reach the opposite stored key only for Czech docket years",
    fc.property(
      DECISION_DOCKET_IDENTITY_FIXTURES.CZE.generated.dockets,
      docketReaderEntryArbitrary,
      fc.integer({ min: 0, max: 99 }),
      ({ filed: docket }, other, digits) => {
        const yy = String(digits).padStart(2, "0");
        const stem = docket.slice(0, docket.lastIndexOf("/") + 1);
        const decisionDate = "2004-03-01";
        const alternate = (caseNumber: string, jurisdiction: string) =>
          attachmentYearAlternative({ caseNumber, jurisdiction, decisionDate });
        const short = stem + yy;
        // Filed by 2004: 00 to 04 are of this century, the rest of the last.
        const [century, otherCentury] =
          digits <= 4 ? ["20", "19"] : ["19", "20"];
        const full = `${stem}${century}${yy}`;
        for (const [incoming, stored] of [
          [short, full],
          [full, short],
        ] as const) {
          const key =
            decisionDocketColumns({
              caseNumber: stored,
              country: "CZE",
              caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            }).docketFamilyKey ?? panic("Missing stored docket key");
          const spelling =
            alternate(incoming, "CZE") ?? panic("Missing year alternative");
          expect(
            docketFamilyKeysToRead(spelling, "CZE", "same_case"),
          ).toContain(key);
          expect(
            docketFamilyKeysToRead(incoming, "CZE", "same_case"),
          ).not.toContain(key);
        }
        expect(alternate(`${stem}${otherCentury}${yy}`, "CZE")).toBeNull();
        expect(alternate(`${full}/${yy}`, "CZE")).toBeNull();
        if (other.jurisdiction !== "CZE") {
          expect(alternate(other.entry, other.jurisdiction)).toBeNull();
        }
      },
    ),
    propertyConfig(),
  );
});
