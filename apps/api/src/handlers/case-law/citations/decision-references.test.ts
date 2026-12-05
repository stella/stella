/**
 * A decision's references project to exactly the rows the row builder wrote
 * before references were derived apart from storage.
 *
 * `__fixtures__/legacy-citation-rows.json` holds, per jurisdiction, the
 * builder's inputs (the extracted citations, the sections, the publisher's
 * procedural keys, the language and the compiled rules with fixed ids) and the
 * rows it returned for them. The outputs are frozen: each vector is planned
 * again through `planDecisionCitations` and projected through
 * `citationRowsOf`, and the result must equal the recorded rows field for
 * field. The census below keeps the vectors covering what the projection
 * decides: both kinds, a mixed, a null and a rule-given polarity, every typed
 * identity the extractor produces, and every hint.
 */

import { panic } from "better-result";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import nodePath from "node:path";
import * as v from "valibot";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type { ScopedDb } from "@/api/db/safe-db";
import { CITATION_COURT_COUNTRIES } from "@/api/handlers/case-law/citation-court-country";
import { CITATION_DECISION_TYPE_HINTS } from "@/api/handlers/case-law/citation-decision-type-hint";
import { CITATION_KINDS } from "@/api/handlers/case-law/citation-kind";
import { deriveDecisionReferences } from "@/api/handlers/case-law/citations/decision-references";
import { extractCitations } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  citationRowsOf,
  planDecisionCitations,
} from "@/api/handlers/case-law/ingestion/pipeline/citations";
import {
  POLARITIES,
  POLARITY,
  POLARITY_CLASSIFIER_VERSION,
  POLARITY_RULE_KIND,
} from "@/api/handlers/case-law/polarity/consts";
import { compileRules } from "@/api/handlers/case-law/polarity/rule-engine";
import { toSafeId } from "@/api/lib/branded-types";

const nullableString = v.nullable(v.string());

const VectorFile = v.object({
  description: v.string(),
  vectors: v.array(
    v.object({
      name: v.string(),
      citingDecisionId: v.string(),
      language: v.string(),
      proceduralKeys: v.array(v.string()),
      rules: v.array(
        v.object({
          id: v.string(),
          pattern: v.string(),
          polarity: v.picklist(POLARITIES),
          confidence: v.number(),
        }),
      ),
      sections: v.array(v.object({ index: v.number(), text: v.string() })),
      citations: v.array(
        v.object({
          citationText: v.string(),
          sectionIndex: v.nullable(v.number()),
          citedDecisionTypeHint: v.nullable(
            v.picklist(CITATION_DECISION_TYPE_HINTS),
          ),
          identifierType: v.picklist(Object.values(DECISION_IDENTIFIER_TYPES)),
          identifierValue: v.string(),
          citedCourtHint: nullableString,
          // Recorded before the court country was read; none of the vectors'
          // sentences marks one.
          citedCourtCountry: v.optional(
            v.nullable(v.picklist(CITATION_COURT_COUNTRIES)),
            null,
          ),
          citedSheetNumber: nullableString,
          citedDecisionDate: nullableString,
        }),
      ),
      rows: v.array(
        v.object({
          citingDecisionId: v.string(),
          citationText: v.string(),
          citationKey: nullableString,
          identifierType: nullableString,
          normalizedIdentifierValue: nullableString,
          citedDecisionTypeHint: nullableString,
          citedCourtHint: nullableString,
          citedCourtCountry: v.optional(nullableString, null),
          citedSheetNumber: nullableString,
          citedDecisionDate: nullableString,
          kind: v.string(),
          sectionIndex: v.nullable(v.number()),
          polarity: nullableString,
          polarityRuleId: nullableString,
        }),
      ),
    }),
  ),
});

const { vectors } = v.parse(
  VectorFile,
  JSON.parse(
    readFileSync(
      nodePath.join(import.meta.dir, "__fixtures__/legacy-citation-rows.json"),
      "utf-8",
    ),
  ),
);

test("a cited US docket uses the same bare key as a decision", () => {
  const citingDecisionId = toSafeId<"caseLawDecision">(
    "018f408f-df16-7f10-bc11-2240f999aa77",
  );
  const citation =
    vectors.flatMap(({ citations }) => citations).at(0) ??
    panic("Missing citation shape fixture");
  const { references } = deriveDecisionReferences({
    citingDecisionId,
    citingJurisdiction: "USA",
    citations: [
      {
        ...citation,
        citationText: "No. C05-8426 (CON)",
        identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        identifierValue: "No. C05-8426 (CON)",
        citedCourtCountry: null,
      },
    ],
    proceduralKeys: new Set(),
    sections: [],
  });
  expect(references.at(0)?.citationKey?.valueOf()).toBe("c05-8426");
  expect(references.at(0)?.identifiers).toEqual([
    { type: "case-number", normalizedValue: "c05-8426" },
  ]);
});

/** The rules come from each vector; nothing may reach for a database. */
const noDatabase: ScopedDb = () =>
  panic("a vector's rules are passed in, never loaded");

test.each(vectors.map((vector) => [vector.name, vector] as const))(
  "%s: the references project to the recorded rows",
  async (_name, vector) => {
    const plan = await planDecisionCitations({
      citations: vector.citations,
      citingDecisionId: toSafeId<"caseLawDecision">(vector.citingDecisionId),
      language: vector.language,
      polarityRules: new Map([
        [
          vector.language,
          compileRules(
            vector.rules.map((rule) => ({
              ...rule,
              kind: POLARITY_RULE_KIND.STANCE,
              id: toSafeId<"caseLawPolarityRule">(rule.id),
            })),
          ),
        ],
      ]),
      proceduralKeys: new Set(vector.proceduralKeys),
      scopedDb: noDatabase,
      sections: vector.sections,
    });
    const rows = citationRowsOf(plan.unwrap()).unwrap();
    const recordedRows = rows.map(
      ({
        polaritySource,
        polarityClassifierVersion,
        polarityEvidenceWindows,
        polarityConfidence,
        citedPart,
        ...row
      }) => {
        expect(citedPart).toBe("not-stated");
        if (row.polarity === null) {
          expect([
            polaritySource,
            polarityClassifierVersion,
            polarityEvidenceWindows,
            polarityConfidence,
          ]).toEqual([null, null, null, null]);
          return row;
        }
        expect(polaritySource).toBe("rule");
        expect(polarityClassifierVersion).toBe(POLARITY_CLASSIFIER_VERSION);
        expect(polarityConfidence).toBeGreaterThan(0);
        expect(polarityEvidenceWindows).not.toBeNull();
        for (const { start, end } of polarityEvidenceWindows ?? []) {
          expect(start).toBeGreaterThanOrEqual(0);
          expect(end).toBeLessThanOrEqual(
            vector.sections.map(({ text }) => text).join("\n").length,
          );
        }
        return row;
      },
    );
    expect(vector.rows).toEqual(recordedRows);
  },
);

test("the vectors cover what the projection decides", () => {
  const rows = vectors.flatMap((vector) => vector.rows);
  expect(vectors.map(({ name }) => name).toSorted()).toEqual(
    ["AUT", "CZE", "EU", "HUN", "POL", "SVK"].toSorted(),
  );
  expect(new Set(rows.map(({ kind }) => kind))).toEqual(
    new Set(CITATION_KINDS),
  );
  const polarities = new Set(rows.map(({ polarity }) => polarity));
  expect(polarities.has(POLARITY.MIXED)).toBe(true);
  expect(polarities.has(null)).toBe(true);
  expect(
    rows.some(
      ({ polarity, polarityRuleId }) =>
        polarity !== POLARITY.MIXED && polarityRuleId !== null,
    ),
  ).toBe(true);
  expect(new Set(rows.map(({ identifierType }) => identifierType))).toEqual(
    new Set([
      DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      DECISION_IDENTIFIER_TYPES.ECLI,
      DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    ]),
  );
  // A typed identity read from a spelling other than the printed one.
  expect(
    rows.some(
      ({ citationKey, normalizedIdentifierValue }) =>
        normalizedIdentifierValue !== citationKey,
    ),
  ).toBe(true);
  for (const hint of [
    "citedDecisionTypeHint",
    "citedCourtHint",
    "citedSheetNumber",
    "citedDecisionDate",
  ] as const) {
    expect(rows.some((row) => row[hint] !== null)).toBe(true);
  }
});

test("a mixed cross-section verdict persists the exact windows read by its rules", async () => {
  const citationText = "23 Cdo 5068/2014";
  const filler = "Background without a mention. ".repeat(30);
  const sections = [
    { index: 0, text: `The court supports authority ${citationText}.` },
    {
      index: 1,
      text: `${filler}The court rejects authority ${citationText}.`,
    },
  ];
  const rules = compileRules([
    {
      id: toSafeId<"caseLawPolarityRule">(
        "00000000-0000-4000-8000-000000000001",
      ),
      pattern: "supports",
      kind: POLARITY_RULE_KIND.STANCE,
      polarity: POLARITY.POSITIVE,
      confidence: 0.9,
    },
    {
      id: toSafeId<"caseLawPolarityRule">(
        "00000000-0000-4000-8000-000000000002",
      ),
      pattern: "rejects",
      kind: POLARITY_RULE_KIND.STANCE,
      polarity: POLARITY.NEGATIVE,
      confidence: 0.9,
    },
  ]);
  const planned = await planDecisionCitations({
    citations: [
      {
        citationText,
        sectionIndex: null,
        citedDecisionTypeHint: null,
        identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        identifierValue: citationText,
        citedCourtHint: null,
        citedCourtCountry: null,
        citedSheetNumber: null,
        citedDecisionDate: null,
      },
    ],
    citingDecisionId: toSafeId<"caseLawDecision">(
      "00000000-0000-4000-8000-000000000003",
    ),
    language: "en",
    polarityRules: new Map([["en", rules]]),
    proceduralKeys: new Set(),
    scopedDb: noDatabase,
    sections,
  });
  const citationPlan = planned.unwrap();
  const reference = citationPlan.references.at(0);
  if (reference === undefined) {
    panic("Expected one citation reference");
  }
  const row = citationRowsOf(citationPlan).unwrap().at(0);
  if (row === undefined) {
    panic("Expected one citation row");
  }
  const storedWindows = row.polarityEvidenceWindows;
  const joined = sections.map(({ text }) => text).join("\n");

  expect(row.polarity).toBe(POLARITY.MIXED);
  expect(reference.reference.polarityWindows?.mentions).toHaveLength(2);
  const polarityWindows = reference.reference.polarityWindows;
  if (polarityWindows === null) {
    panic("Expected polarity evidence windows");
  }
  expect(storedWindows).toEqual(polarityWindows.evidenceWindows);
  expect(storedWindows).toHaveLength(2);
  expect(
    storedWindows?.map(({ start, end }) => joined.slice(start, end)),
  ).toEqual(
    expect.arrayContaining([
      expect.stringContaining("supports"),
      expect.stringContaining("rejects"),
    ]),
  );
});

test("a court marked as another state's reaches the stored row", async () => {
  // Ústavný súd SR, III. ÚS 603/2017, citing the Czech Supreme Court.
  const text =
    "(rozsudok Najvyššieho súdu Českej republiky sp. zn. 29 Cdo 3317/2007 z 24. 6. 2009, m. m. rozsudok Najvyššieho súdu Českej republiky sp. zn. 29 Cdo 5260/2007 z 19. 8. 2009, sp. zn. 29 Cdo 680/2008 z 28. 5. 2009)";
  const sections = [{ index: 0, text }];
  const plan = await planDecisionCitations({
    citations: extractCitations(sections),
    citingDecisionId: toSafeId<"caseLawDecision">(
      "00000000-0000-4000-8000-000000000004",
    ),
    language: "sk",
    polarityRules: new Map([["sk", compileRules([])]]),
    proceduralKeys: new Set(),
    scopedDb: noDatabase,
    sections,
  });
  const rows = citationRowsOf(plan.unwrap()).unwrap();
  expect(
    rows.map(({ citationText, citedCourtCountry }) => [
      citationText,
      citedCourtCountry,
    ]),
  ).toEqual([
    ["sp. zn. 29 Cdo 3317/2007", "CZE"],
    ["sp. zn. 29 Cdo 5260/2007", "CZE"],
    // Listed after a marked docket with no court phrase of its own.
    ["sp. zn. 29 Cdo 680/2008", null],
  ]);
});
