import { panic } from "better-result";
import { expect, test } from "bun:test";

import {
  DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
} from "@stll/legal-ast/decision-identifier";
import { US_CODE_READER_REVISION } from "@stll/legal-atlas/us-code-citations";
import {
  GLOBAL_MORPHOLOGY_KEY,
  MORPHOLOGY_LANGUAGES,
  MORPHOLOGY_REVISIONS,
  morphologyKey,
} from "@stll/legal-morphology/stem";

import { createSafeId } from "@/api/lib/branded-types";
import { usKeyBuilderDigest } from "@/api/lib/case-law/us-provision-keys";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexContractDigest,
  type CorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CaseLawProjectionInput,
  caseLawProjectionTitle,
  corpusIndexProjectionErases,
  corpusIndexProjectionTarget,
  deriveCorpusIndexProjectionDescriptor,
  type LegislationV2ProjectionInput,
  undeclaredLanguageFingerprintFields,
} from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { caseLawProjectionInputFromCanonical } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { EMPTY_CORPUS_CONTENT_HASHES } from "@/api/lib/legal-search/corpus-storage";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";
import { PARTIAL_OBSERVATION_KEY } from "@/api/lib/legal-search/partial-observation-sql";

import additions from "./corpus-index-projection-title.additions.json";
import {
  TITLE_PROJECTION_FIXTURES,
  TITLE_PROJECTION_MANIFESTS,
} from "./corpus-index-projection-title.fixtures";
import goldenTitles from "./corpus-index-projection-title.golden.json";

const CASE_LAW_INPUT = {
  family: "case_law",
  documentId: "0198e331-e578-7000-8000-000000000001",
  sourceId: "0198e331-e578-7000-8000-000000000002",
  jurisdiction: "CZE",
  language: "cs",
  documentType: "judgment",
  contentHash: "a".repeat(64),
  redistributionEligible: true,
  redacted: false,
  listingOnly: false,
  retired: false,
  courtSentences: [],
  provisionKeys: [],
  rankingSignals: {
    citationAuthorityBucket: 0,
    languageGroupKey: null,
    languageGroupShared: false,
  },
  vacatedFrom: null,
  caseNumber: "4 As 3/2008",
  identifiers: [
    { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: "4 As 3/2008" },
    {
      type: DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER,
      value: "NSS-4-AS-3-2008",
    },
  ],
  identifiersOmitted: 0,
  court: "Nejvyšší správní soud",
  courtId: null,
  decisionDate: "2008-02-27",
  ecli: null,
  metadata: null,
} as const satisfies CaseLawProjectionInput;

const USA_INPUT = {
  ...CASE_LAW_INPUT,
  jurisdiction: "USA",
  language: "en",
  caseNumber: "No. 29-84731",
  identifiers: [
    { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: "No. 29-84731" },
  ],
  court: "Supreme Court of the United States",
  courtId: "scotus",
} as const satisfies CaseLawProjectionInput;

const LEGISLATION_INPUT = {
  family: "legislation",
  documentId: "0198e331-e578-7000-8000-000000000003",
  sourceId: "0198e331-e578-7000-8000-000000000004",
  jurisdiction: "CZE",
  language: "cs",
  documentType: "act",
  contentHash: "b".repeat(64),
  redistributionEligible: true,
  title: "Občanský zákoník",
  status: "current",
  effectiveDate: "2014-01-01",
  versionValidFrom: "2014-01-01",
  versionValidTo: null,
  eli: "eli/cz/sb/2012/89",
  ...EFFECTIVE_CONSOLIDATION,
} as const satisfies LegislationV2ProjectionInput;

test("case-law title and fingerprint use the primary-first projection", () => {
  const { documentId, sourceId } = {
    documentId: createSafeId<"caseLawDecision">(),
    sourceId: createSafeId<"caseLawSource">(),
  };
  const canonical = {
    ...USA_INPUT,
    documentId,
    sourceId,
    identifiers: [
      ...USA_INPUT.identifiers,
      {
        type: DECISION_IDENTIFIER_TYPES.ECLI,
        value: "ECLI:US:SCOTUS:2029:94731",
      },
      {
        type: DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER,
        value: "SCOTUS-2029-94731",
      },
      {
        type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        value: "947 U.S. 831",
      },
    ],
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    redactedAt: null,
    retiredAt: null,
    sourceDescriptor: null,
  } as const;
  const input = caseLawProjectionInputFromCanonical(canonical);
  expect(caseLawProjectionTitle(input)).toBe(
    "No. 29-84731 · 947 U.S. 831 · ECLI:US:SCOTUS:2029:94731 · SCOTUS-2029-94731 — Supreme Court of the United States",
  );
  const first = deriveCorpusIndexProjectionDescriptor(
    CORPUS_INDEX_MANIFESTS.case_law_v5,
    { ...input, redistributionEligible: true },
  );
  const second = deriveCorpusIndexProjectionDescriptor(
    CORPUS_INDEX_MANIFESTS.case_law_v5,
    {
      ...caseLawProjectionInputFromCanonical({
        ...canonical,
        identifiers: canonical.identifiers.toReversed(),
      }),
      redistributionEligible: true,
    },
  );
  expect(first).toEqual(second);
  expect(first).toMatchObject({
    action: "upsert",
    indexId: "case_law_v5_usa",
  });
  expect(first.action === "upsert" ? first.fingerprint : "").toMatch(
    /^[0-9a-f]{64}$/u,
  );
});

test("each declared jurisdiction has exactly one title baseline per fixture", () => {
  const cases = [...goldenTitles.cases, ...additions.cases];
  expect(cases.map(({ name }) => name).toSorted()).toEqual(
    TITLE_PROJECTION_FIXTURES.map(({ name }) => name).toSorted(),
  );
  for (const { name, canonical } of TITLE_PROJECTION_FIXTURES) {
    const expected = cases.find((entry) => entry.name === name);
    if (expected === undefined) {
      panic(`Missing title baseline for ${name}`);
    }
    const input = {
      ...caseLawProjectionInputFromCanonical(canonical),
      redistributionEligible: true,
    };
    expect(caseLawProjectionTitle(input), name).toBe(expected.title);
    for (const generation of TITLE_PROJECTION_MANIFESTS) {
      expect(
        deriveCorpusIndexProjectionDescriptor(
          CORPUS_INDEX_MANIFESTS[generation],
          input,
        ),
      ).toMatchObject({
        action: "upsert",
        fingerprint: expected.fingerprints[generation],
      });
    }
  }
});

test("a decision past the shown cap projects its first identifiers and counts the rest", () => {
  // Value order differs from canonical order, so the slice must sort first.
  const caseNumbers = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: `12-${String(1000 - index)}`,
    }));
  const primary = {
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value: "12-1000",
  };
  const canonical = (count: number) =>
    caseLawProjectionInputFromCanonical({
      ...CASE_LAW_INPUT,
      documentId: createSafeId<"caseLawDecision">(),
      sourceId: createSafeId<"caseLawSource">(),
      redactedAt: null,
      retiredAt: null,
      sourceDescriptor: null,
      caseNumber: primary.value,
      caseNumberType: primary.type,
      identifiers: caseNumbers(count),
    });
  const stored = canonical(356);

  expect(stored.identifiers).toEqual([
    primary,
    ...caseNumbers(356)
      .slice(1)
      .toSorted((left, right) => (left.value < right.value ? -1 : 1))
      .slice(0, DECISION_IDENTIFIER_SHOWN_MAX_COUNT - 1),
  ]);
  expect(stored.identifiersOmitted).toBe(
    356 - DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  );
  expect(
    canonical(DECISION_IDENTIFIER_SHOWN_MAX_COUNT).identifiersOmitted,
  ).toBe(0);

  const fingerprintOf = (input: CaseLawProjectionInput) => {
    const descriptor = deriveCorpusIndexProjectionDescriptor(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
      { ...input, documentId: CASE_LAW_INPUT.documentId },
    );
    return descriptor.action === "upsert" ? descriptor.fingerprint : null;
  };
  // The shown identifiers are the same; only the hidden count differs.
  expect(
    fingerprintOf({
      ...stored,
      identifiersOmitted: 325,
      identifiersOmittedByType: {
        [DECISION_IDENTIFIER_TYPES.CASE_NUMBER]: 325,
      },
    }),
  ).not.toBe(fingerprintOf(stored));
  expect(
    fingerprintOf({
      ...stored,
      identifiersOmittedByType: {
        [DECISION_IDENTIFIER_TYPES.CASE_NUMBER]: 323,
        [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION]: 1,
      },
    }),
  ).not.toBe(fingerprintOf(stored));
  expect(
    fingerprintOf({
      ...canonical(DECISION_IDENTIFIER_STORED_MAX_COUNT),
      identifiers: stored.identifiers,
    }),
  ).not.toBe(fingerprintOf(stored));
});

test("every projected metadata change invalidates the input fingerprint", () => {
  const first = deriveCorpusIndexProjectionDescriptor(
    CORPUS_INDEX_MANIFESTS.case_law_v5,
    CASE_LAW_INPUT,
  );
  const changed = deriveCorpusIndexProjectionDescriptor(
    CORPUS_INDEX_MANIFESTS.case_law_v5,
    { ...CASE_LAW_INPUT, court: "Ústavní soud" },
  );
  expect(changed).not.toEqual(first);
});

test("redaction, a listing-only row, missing or empty payload, and redistribution revocation erase", () => {
  for (const input of [
    { ...CASE_LAW_INPUT, redacted: true },
    // The row was listed and never served: durable, and never projected. It
    // is erased even carrying a body, which a partial refresh can give it
    // while the marker still stands.
    { ...CASE_LAW_INPUT, listingOnly: true },
    { ...CASE_LAW_INPUT, contentHash: null },
    { ...CASE_LAW_INPUT, redistributionEligible: false },
  ]) {
    expect(
      deriveCorpusIndexProjectionDescriptor(
        CORPUS_INDEX_MANIFESTS.case_law_v5,
        input,
      ),
    ).toEqual({ action: "erase" });
  }
  // A twin retired into its canonical copy leaves every generation, and the
  // same decision reinstated is owed its copy again.
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS).filter(
    ({ family }) => family === "case_law",
  )) {
    expect(
      corpusIndexProjectionErases(manifest, {
        ...CASE_LAW_INPUT,
        retired: true,
      }),
    ).toBe(true);
    expect(corpusIndexProjectionErases(manifest, CASE_LAW_INPUT)).toBe(false);
  }
  for (const contentHash of EMPTY_CORPUS_CONTENT_HASHES) {
    expect(
      deriveCorpusIndexProjectionDescriptor(
        CORPUS_INDEX_MANIFESTS.case_law_v5,
        { ...CASE_LAW_INPUT, contentHash },
      ),
    ).toEqual({ action: "erase" });
  }
});

test("persisted observation kinds erase only listings, including legacy listing markers", () => {
  for (const { marker, action } of [
    { marker: { isListingOnly: true }, action: "erase" },
    {
      marker: { detail: "listing-only", isListingOnly: true },
      action: "erase",
    },
    { marker: { detail: "secondary-refused" }, action: "upsert" },
    { marker: { detail: "complete" }, action: "upsert" },
  ] as const) {
    const input = caseLawProjectionInputFromCanonical({
      ...CASE_LAW_INPUT,
      documentId: createSafeId<"caseLawDecision">(),
      sourceId: createSafeId<"caseLawSource">(),
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      redactedAt: null,
      retiredAt: null,
      sourceDescriptor: null,
      metadata: { [PARTIAL_OBSERVATION_KEY]: marker },
    });
    expect(
      deriveCorpusIndexProjectionDescriptor(
        CORPUS_INDEX_MANIFESTS.case_law_v5,
        input,
      ).action,
    ).toBe(action);
  }
});

test("legislation uses the open jurisdiction route and exact metadata", () => {
  const first = deriveCorpusIndexProjectionDescriptor(
    CORPUS_INDEX_MANIFESTS.legislation_v2,
    LEGISLATION_INPUT,
  );
  expect(first).toMatchObject({
    action: "upsert",
    indexId: "legislation_v2_cze",
  });
  expect(
    deriveCorpusIndexProjectionDescriptor(
      CORPUS_INDEX_MANIFESTS.legislation_v2,
      { ...LEGISLATION_INPUT, status: "repealed" },
    ),
  ).not.toEqual(first);
});

const legislationFingerprintOf = (input: LegislationV2ProjectionInput) => {
  const descriptor = deriveCorpusIndexProjectionDescriptor(
    CORPUS_INDEX_MANIFESTS.legislation_v2,
    input,
  );
  return descriptor.action === "upsert" ? descriptor.fingerprint : null;
};

/**
 * The fingerprint of `LEGISLATION_INPUT` computed before versions carried a
 * classification. Every stored version then was untyped, so it must keep this
 * value byte for byte or the whole legislation corpus re-projects.
 */
const UNTYPED_LEGISLATION_FINGERPRINT =
  "183e924c4b0e5e7a9a231ff18fbfbb0b901c3c62c62ddd8578b5fcaf1e12bd89";

test("an untyped legislation version keeps the fingerprint it had before classifications", () => {
  expect(legislationFingerprintOf(LEGISLATION_INPUT)).toBe(
    UNTYPED_LEGISLATION_FINGERPRINT,
  );
  // A work kept as one text is told apart by its dates, which the
  // fingerprint already covers, so its kind adds nothing.
  expect(
    legislationFingerprintOf({
      ...LEGISLATION_INPUT,
      expressionKind: "unversioned",
    }),
  ).toBe(UNTYPED_LEGISLATION_FINGERPRINT);
});

test("a withdrawn legislation version erases, whatever its basis", () => {
  for (const windowDispositionBasis of [
    "publisher-unlisted",
    "listed-not-stored",
    "deferred-promulgated",
  ] as const) {
    expect(
      deriveCorpusIndexProjectionDescriptor(
        CORPUS_INDEX_MANIFESTS.legislation_v2,
        {
          ...LEGISLATION_INPUT,
          windowDisposition: "withdrawn",
          windowDispositionBasis,
        },
      ),
    ).toEqual({ action: "erase" });
  }
});

test("a typed legislation classification moves the fingerprint, and each one differently", () => {
  const typed = [
    { ...LEGISLATION_INPUT, expressionKind: "promulgated" },
    {
      ...LEGISLATION_INPUT,
      windowDisposition: "never-in-force",
      windowDispositionBasis: "publisher-flag",
    },
    {
      ...LEGISLATION_INPUT,
      windowDisposition: "never-in-force",
      windowDispositionBasis: "replaced-same-day",
    },
    {
      ...LEGISLATION_INPUT,
      windowDisposition: "invalid-window",
      windowDispositionBasis: "reversed",
    },
  ] as const satisfies readonly LegislationV2ProjectionInput[];
  const fingerprints = typed.map(legislationFingerprintOf);

  expect(fingerprints).not.toContain(null);
  expect(fingerprints).not.toContain(UNTYPED_LEGISLATION_FINGERPRINT);
  expect(new Set(fingerprints).size).toBe(typed.length);
});

test("manifest and projection families cannot be crossed", () => {
  expect(() =>
    deriveCorpusIndexProjectionDescriptor(
      CORPUS_INDEX_MANIFESTS.legislation_v2,
      CASE_LAW_INPUT,
    ),
  ).toThrow("Corpus projection family mismatch");
});

const fingerprintOf = (
  manifest: CorpusIndexManifest,
  input: CaseLawProjectionInput,
): string | null => {
  const descriptor = deriveCorpusIndexProjectionDescriptor(manifest, input);
  return descriptor.action === "upsert" ? descriptor.fingerprint : null;
};

test("only a generation that indexes the summary fingerprints it", () => {
  const withSummary = {
    ...CASE_LAW_INPUT,
    metadata: { legalSentence: "Právní věta" },
  };

  // v5 never writes the field, so a publisher editing the summary must not
  // re-project the generation currently serving.
  expect(
    deriveCorpusIndexProjectionDescriptor(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
      withSummary,
    ),
  ).toEqual(
    deriveCorpusIndexProjectionDescriptor(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
      CASE_LAW_INPUT,
    ),
  );
  expect(
    deriveCorpusIndexProjectionDescriptor(
      CORPUS_INDEX_MANIFESTS.case_law_v6,
      withSummary,
    ),
  ).not.toEqual(
    deriveCorpusIndexProjectionDescriptor(
      CORPUS_INDEX_MANIFESTS.case_law_v6,
      CASE_LAW_INPUT,
    ),
  );
  // A metadata key no source of the summary names changes nothing anywhere.
  expect(
    deriveCorpusIndexProjectionDescriptor(CORPUS_INDEX_MANIFESTS.case_law_v6, {
      ...CASE_LAW_INPUT,
      metadata: { unrelated: "bookkeeping" },
    }),
  ).toEqual(
    deriveCorpusIndexProjectionDescriptor(
      CORPUS_INDEX_MANIFESTS.case_law_v6,
      CASE_LAW_INPUT,
    ),
  );
});

/**
 * The projection census. A fingerprint moving re-projects every document it
 * covers, so these change only when the manifest digest or what the generation
 * writes changes, and then deliberately. Extend the map with a new generation;
 * edit an entry only for a generation nothing has built, never to make a test
 * pass.
 */
const EXPECTED_FINGERPRINTS = {
  case_law_v5:
    "67b6e403467118f9e7369c10b8f2de9d76d3297033926efb81b2cc47945d7acf",
  case_law_v6:
    "f52ff99433302ac499667cf09c3745046db4a5451bb5c46e218eb8bc8d8376f1",
  case_law_v7:
    "d3ef561a8db3feab3ff67a726b743840d1c1224baedc9e5dc1777c462f9f5fd9",
} as const;

test("v7 fingerprints the sentence and the classification apart", () => {
  const tagged = {
    ...CASE_LAW_INPUT,
    metadata: { legalArea: "Daně" },
  } as const satisfies CaseLawProjectionInput;
  const written = {
    ...CASE_LAW_INPUT,
    metadata: { legalSentence: "Daně" },
  } as const satisfies CaseLawProjectionInput;

  // v6 reads both through one field, so the two decisions project the same
  // way: the tag is written where the sentence would have been.
  expect(fingerprintOf(CORPUS_INDEX_MANIFESTS.case_law_v6, tagged)).toBe(
    fingerprintOf(CORPUS_INDEX_MANIFESTS.case_law_v6, written),
  );
  // v7 writes them to different fields, so they are different projections and
  // a fingerprint that could not tell them apart would leave one of them
  // holding the other's document.
  expect(fingerprintOf(CORPUS_INDEX_MANIFESTS.case_law_v7, tagged)).not.toBe(
    fingerprintOf(CORPUS_INDEX_MANIFESTS.case_law_v7, written),
  );
  // Both readings are covered, so editing either re-projects.
  for (const input of [tagged, written]) {
    expect(fingerprintOf(CORPUS_INDEX_MANIFESTS.case_law_v7, input)).not.toBe(
      fingerprintOf(CORPUS_INDEX_MANIFESTS.case_law_v7, CASE_LAW_INPUT),
    );
  }
});

test("only a generation that writes stem fields fingerprints the stemmer set", () => {
  // Stems are content: the manifest digest pins the fields, not the algorithms
  // filling them, so a new language or a Snowball upgrade has to move v6's
  // fingerprint and re-project, and has to leave v5 — which writes no stem
  // field — exactly where it is.
  expect(
    fingerprintOf(CORPUS_INDEX_MANIFESTS.case_law_v5, CASE_LAW_INPUT),
  ).toBe(EXPECTED_FINGERPRINTS.case_law_v5);
  expect(
    fingerprintOf(CORPUS_INDEX_MANIFESTS.case_law_v6, CASE_LAW_INPUT),
  ).toBe(EXPECTED_FINGERPRINTS.case_law_v6);
  expect(
    fingerprintOf(CORPUS_INDEX_MANIFESTS.case_law_v7, CASE_LAW_INPUT),
  ).toBe(EXPECTED_FINGERPRINTS.case_law_v7);
});

/**
 * Fingerprints computed before stemmer revisions became per language, when
 * every document of a stem-writing generation carried one global key. A
 * document whose language has not changed since must keep its fingerprint
 * byte for byte, or it re-projects for a change to another language's
 * stemmer.
 */
const GLOBAL_KEY_FINGERPRINTS = [
  {
    generation: "case_law_v6",
    jurisdiction: "CZE",
    language: "cs",
    fingerprint:
      "5540500bcbe8acfbe983d4841afa81d92bab4e2bbcddd2c7bd025073518bad59",
  },
  {
    generation: "case_law_v7",
    jurisdiction: "CZE",
    language: "cs",
    fingerprint:
      "60363da479c398457526c95b5c1230c984664349b0419fee5b577e78f61b4dbd",
  },
  {
    generation: "case_law_v6",
    jurisdiction: "POL",
    language: "pl",
    fingerprint:
      "a8208e052c40cfcaa1012ab094e8a3addd53e986dd28fa9cf8f98ff2296a842d",
  },
  {
    generation: "case_law_v7",
    jurisdiction: "POL",
    language: "pl",
    fingerprint:
      "1ddd23f9d182101bf056ce28b357460183710f1e47a4d25ca7e4516aca479192",
  },
  {
    generation: "case_law_v6",
    jurisdiction: "EU",
    language: "fr",
    fingerprint:
      "974a1fd4030519dc1b8c501c6f84628340c376e0e4f658bfb91b35e5c249bbd1",
  },
  {
    generation: "case_law_v7",
    jurisdiction: "EU",
    language: "fr",
    fingerprint:
      "75ebedd1b3de4d3f1a85d32884ca9a118647d9b10fb954d6caddbd44e39f1ba1",
  },
  // Maltese has no stemmer: the document carries the key all the same.
  {
    generation: "case_law_v6",
    jurisdiction: "EU",
    language: "mt",
    fingerprint:
      "fa52e3128ac3964f34fc7eeff5ceb8ed1cdd345e89d49a024eb405584107d701",
  },
  {
    generation: "case_law_v7",
    jurisdiction: "EU",
    language: "mt",
    fingerprint:
      "ab9c475c59b604f50f68b287453b43757cbc7330cb56f2e7aeaa4fc6922b76f7",
  },
  {
    generation: "case_law_v6",
    jurisdiction: "AUT",
    language: "de",
    fingerprint:
      "2674245a7c6c13e83cf4aa98207fa16db9da834aafa3499e4859bccba6fcae41",
  },
  {
    generation: "case_law_v7",
    jurisdiction: "AUT",
    language: "de",
    fingerprint:
      "5fbe7d8e87fd027d3cd5eeee3c2f565d94913c81b81087e3af4304fff535b32b",
  },
  {
    generation: "case_law_v6",
    jurisdiction: "HUN",
    language: "hu",
    fingerprint:
      "df153ea9217857bdba3a66cc97dbc3341f5c16ce626cd615a41be0996b39de35",
  },
  {
    generation: "case_law_v7",
    jurisdiction: "HUN",
    language: "hu",
    fingerprint:
      "379f6a7905b0837b33e0b847ff7c14b2e3126823a181dc503e5773947c86032f",
  },
  {
    generation: "case_law_v6",
    jurisdiction: "SVK",
    language: "sk",
    fingerprint:
      "52e27eb96ebc57c10545481cb6158798b5cf5b1a45fb4326511f4e1c65160186",
  },
  {
    generation: "case_law_v7",
    jurisdiction: "SVK",
    language: "sk",
    fingerprint:
      "25d74ad07d2c8839c35e17fbb92b0f81436d2b2bb2099e314199bf1809dae7a3",
  },
] as const;

test("a stemmer revision re-projects only its own language's documents", () => {
  for (const pin of GLOBAL_KEY_FINGERPRINTS) {
    const current = fingerprintOf(CORPUS_INDEX_MANIFESTS[pin.generation], {
      ...CASE_LAW_INPUT,
      identifiers: [{ type: "docket", value: "4 As 3/2008" }],
      court: "Soud",
      jurisdiction: pin.jurisdiction,
      language: pin.language,
    });
    const label = `${pin.generation} ${pin.jurisdiction} ${pin.language}`;
    // Slovak is at revision 1, so its documents move and nothing else does.
    if (pin.language === "sk") {
      expect(current, label).not.toBe(pin.fingerprint);
    } else {
      expect(current, label).toBe(pin.fingerprint);
    }
  }
});

test("every language still at revision 0 keeps the global key", () => {
  expect(GLOBAL_MORPHOLOGY_KEY).toBe(
    "v3.1.1+cs,da,de,el,en,es,et,fi,fr,ga,hu,it,lt,nl,pl,pt,ro,sk,sv",
  );
  expect(morphologyKey(null)).toBe(GLOBAL_MORPHOLOGY_KEY);
  for (const language of MORPHOLOGY_LANGUAGES) {
    expect(morphologyKey(language) === GLOBAL_MORPHOLOGY_KEY, language).toBe(
      MORPHOLOGY_REVISIONS[language] === 0,
    );
  }
});

test("a court-partitioned decision's fingerprint covers its court identity and contract", () => {
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
  const corrected = {
    ...USA_INPUT,
    court: "Court of Appeals for the First Circuit",
    courtId: "ca1",
  } as const satisfies CaseLawProjectionInput;
  // A court correction keeps the index and moves the fingerprint, so the
  // decision's desired state changes and its projection is replaced.
  for (const input of [USA_INPUT, corrected]) {
    expect(
      deriveCorpusIndexProjectionDescriptor(manifest, input),
    ).toMatchObject({ action: "upsert", indexId: "case_law_v7_usa" });
  }
  expect(fingerprintOf(manifest, USA_INPUT)).not.toBe(
    fingerprintOf(manifest, corrected),
  );
  // Each generation's effective contract is its own.
  expect(
    new Set(
      [
        CORPUS_INDEX_MANIFESTS.case_law_v5,
        CORPUS_INDEX_MANIFESTS.case_law_v6,
        manifest,
      ].map((each) => fingerprintOf(each, USA_INPUT)),
    ).size,
  ).toBe(3);
});

test("a court-partitioned decision without a resolvable court identity fails the projection", () => {
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
  expect(() =>
    deriveCorpusIndexProjectionDescriptor(manifest, {
      ...USA_INPUT,
      courtId: null,
    }),
  ).toThrow("no court id");
  expect(() =>
    deriveCorpusIndexProjectionDescriptor(manifest, {
      ...USA_INPUT,
      court: "Supreme Court",
    }),
  ).toThrow("does not match the directory");
  // An erasure needs no identity: the row is leaving the index.
  expect(
    deriveCorpusIndexProjectionDescriptor(manifest, {
      ...USA_INPUT,
      courtId: null,
      redacted: true,
    }),
  ).toEqual({ action: "erase" });
});

test("a group under its manifest's contract never reads a court id into its fingerprint", () => {
  for (const manifest of [
    CORPUS_INDEX_MANIFESTS.case_law_v5,
    CORPUS_INDEX_MANIFESTS.case_law_v6,
    CORPUS_INDEX_MANIFESTS.case_law_v7,
  ]) {
    expect(
      fingerprintOf(manifest, { ...CASE_LAW_INPUT, courtId: "scotus" }),
    ).toBe(EXPECTED_FINGERPRINTS[manifest.generation]);
  }
});

const PROVISION_KEYS = [
  "262/2006 Sb.|par_316",
  "262/2006 Sb.|par_316-odst_2",
  "262/2006 Sb.|par_316-odst_2-pism_a",
] as const;

test("a Czech decision is owed both indexes while v9 builds: v8 unchanged, v9 with its keys", () => {
  const v8 = CORPUS_INDEX_MANIFESTS.case_law_v8;
  const v9 = CORPUS_INDEX_MANIFESTS.case_law_v9;
  const withKeys = { ...CASE_LAW_INPUT, provisionKeys: PROVISION_KEYS };
  // The serving generation's descriptor is the one it always had: the keys
  // and the build beside it change neither its index nor its fingerprint.
  expect(deriveCorpusIndexProjectionDescriptor(v8, withKeys)).toEqual(
    deriveCorpusIndexProjectionDescriptor(v8, CASE_LAW_INPUT),
  );
  expect(deriveCorpusIndexProjectionDescriptor(v8, withKeys)).toMatchObject({
    action: "upsert",
    indexId: "case_law_v8_cs_sk",
  });
  expect(fingerprintOf(CORPUS_INDEX_MANIFESTS.case_law_v7, withKeys)).toBe(
    EXPECTED_FINGERPRINTS.case_law_v7,
  );
  // The building generation is owed the same decision in its own group.
  expect(deriveCorpusIndexProjectionDescriptor(v9, withKeys)).toMatchObject({
    action: "upsert",
    indexId: "case_law_v9_cze",
  });
  expect(fingerprintOf(v9, withKeys)).not.toBe(fingerprintOf(v8, withKeys));
});

test("a Czech decision's v9 fingerprint covers its sorted provision keys", () => {
  const v9 = CORPUS_INDEX_MANIFESTS.case_law_v9;
  const none = fingerprintOf(v9, CASE_LAW_INPUT);
  const some = fingerprintOf(v9, {
    ...CASE_LAW_INPUT,
    provisionKeys: PROVISION_KEYS,
  });
  // A link recorded, corrected or removed re-projects the decision.
  expect(some).not.toBe(none);
  expect(
    fingerprintOf(v9, {
      ...CASE_LAW_INPUT,
      provisionKeys: PROVISION_KEYS.slice(0, 2),
    }),
  ).not.toBe(some);
  // Order is not a change.
  expect(
    fingerprintOf(v9, {
      ...CASE_LAW_INPUT,
      provisionKeys: PROVISION_KEYS.toReversed(),
    }),
  ).toBe(some);
});

test("a United States decision's v13 fingerprint moves with its text, its reader and its key builder, and with no recorded key", () => {
  const v13 = CORPUS_INDEX_MANIFESTS.case_law_v13;
  const fingerprint = fingerprintOf(v13, USA_INPUT);
  expect(
    fingerprintOf(v13, { ...USA_INPUT, contentHash: "c".repeat(64) }),
  ).not.toBe(fingerprint);
  expect(
    fingerprintOf(v13, { ...USA_INPUT, provisionKeys: PROVISION_KEYS }),
  ).toBe(fingerprint);

  const target = corpusIndexProjectionTarget(v13, "USA");
  const contract = target.groupContract;
  if (contract?.type !== "provision_keys_v1") {
    throw new TypeError("v13 holds United States decisions with their keys");
  }
  const { source } = contract.artifact.provisionKeys;
  const readAt = (readerRevision: number, keyBuilderDigest: string) => {
    const descriptor = deriveCorpusIndexProjectionDescriptor(v13, USA_INPUT, {
      ...target,
      groupContract: {
        ...contract,
        effectiveDigest: corpusIndexContractDigest({
          ...contract.artifact,
          provisionKeys: {
            ...contract.artifact.provisionKeys,
            source: { ...source, readerRevision, keyBuilderDigest },
          },
        }),
      },
    });
    return descriptor.action === "upsert" ? descriptor.fingerprint : null;
  };
  const builder = usKeyBuilderDigest();
  expect(readAt(US_CODE_READER_REVISION, builder)).toBe(fingerprint);
  expect(readAt(US_CODE_READER_REVISION + 1, builder)).not.toBe(fingerprint);
  expect(readAt(US_CODE_READER_REVISION, "0".repeat(64))).not.toBe(fingerprint);
});

test("a group without the provision keys field never reads keys into its fingerprint", () => {
  for (const manifest of [
    CORPUS_INDEX_MANIFESTS.case_law_v5,
    CORPUS_INDEX_MANIFESTS.case_law_v6,
    CORPUS_INDEX_MANIFESTS.case_law_v7,
    CORPUS_INDEX_MANIFESTS.case_law_v8,
    CORPUS_INDEX_MANIFESTS.case_law_v9,
  ]) {
    for (const input of [
      { ...CASE_LAW_INPUT, jurisdiction: "SVK" },
      { ...CASE_LAW_INPUT, jurisdiction: "POL", language: "pl" },
      { ...CASE_LAW_INPUT, jurisdiction: "AUT", language: "de" },
      USA_INPUT,
    ]) {
      expect(
        fingerprintOf(manifest, { ...input, provisionKeys: PROVISION_KEYS }),
      ).toBe(fingerprintOf(manifest, input));
    }
  }
});

test("a generation the jurisdiction-serving pointer moved away from owes its copy an erasure", () => {
  const v8 = CORPUS_INDEX_MANIFESTS.case_law_v8;
  const v9 = CORPUS_INDEX_MANIFESTS.case_law_v9;
  // No pointer row: the serving generation keeps the decision.
  expect(deriveCorpusIndexProjectionDescriptor(v8, CASE_LAW_INPUT).action).toBe(
    "upsert",
  );
  // After the flip the pointer names v9: v8 erases, v9 keeps.
  const flipped = { ...CASE_LAW_INPUT, vacatedFrom: "case_law_v8" };
  expect(deriveCorpusIndexProjectionDescriptor(v8, flipped)).toEqual({
    action: "erase",
  });
  expect(deriveCorpusIndexProjectionDescriptor(v9, flipped).action).toBe(
    "upsert",
  );
  // Only the vacated generation erases: a whole generation being built for
  // promotion while the pointer is set still projects the decision, or its
  // Czech search would be incomplete once the promotion clears the pointer.
  for (const whole of [
    CORPUS_INDEX_MANIFESTS.case_law_v5,
    CORPUS_INDEX_MANIFESTS.case_law_v6,
    CORPUS_INDEX_MANIFESTS.case_law_v7,
  ]) {
    expect(deriveCorpusIndexProjectionDescriptor(whole, flipped).action).toBe(
      "upsert",
    );
  }
  // The fingerprint of what v9 keeps does not depend on where readers are
  // pointed, so the flip re-projects nothing there.
  expect(fingerprintOf(v9, flipped)).toBe(fingerprintOf(v9, CASE_LAW_INPUT));
});

const RANKED_INPUT = {
  ...CASE_LAW_INPUT,
  jurisdiction: "SVK",
  rankingSignals: {
    citationAuthorityBucket: 9,
    languageGroupKey: "ECLI:SK:NSSR:2008:1",
    languageGroupShared: false,
  },
} as const satisfies CaseLawProjectionInput;

/** Each way a decision's written signals move without the decision changing. */
const MOVED_SIGNALS = [
  {
    ...RANKED_INPUT,
    rankingSignals: {
      ...RANKED_INPUT.rankingSignals,
      citationAuthorityBucket: 10,
    },
  },
  {
    ...RANKED_INPUT,
    rankingSignals: {
      ...RANKED_INPUT.rankingSignals,
      languageGroupShared: true,
    },
  },
  {
    ...RANKED_INPUT,
    rankingSignals: {
      ...RANKED_INPUT.rankingSignals,
      languageGroupKey: "ECLI:SK:NSSR:2008:2",
    },
  },
  { ...RANKED_INPUT, courtId: "sk-court-7" },
] as const satisfies readonly CaseLawProjectionInput[];

test("a moved ranking signal re-projects the decision in the generation that writes it", () => {
  const v10 = CORPUS_INDEX_MANIFESTS.case_law_v10;
  const base = fingerprintOf(v10, RANKED_INPUT);
  expect(base).not.toBeNull();
  const moved = MOVED_SIGNALS.map((input) => fingerprintOf(v10, input));
  for (const fingerprint of moved) {
    expect(fingerprint).not.toBeNull();
    expect(fingerprint).not.toBe(base);
  }
  // Each signal moves the fingerprint on its own.
  expect(new Set(moved).size).toBe(MOVED_SIGNALS.length);
  // The same signals derive the same fingerprint.
  expect(
    fingerprintOf(v10, {
      ...RANKED_INPUT,
      rankingSignals: { ...RANKED_INPUT.rankingSignals },
    }),
  ).toBe(base);
});

test("a generation without ranking signals never reads them into its fingerprint", () => {
  for (const manifest of [
    CORPUS_INDEX_MANIFESTS.case_law_v5,
    CORPUS_INDEX_MANIFESTS.case_law_v6,
    CORPUS_INDEX_MANIFESTS.case_law_v7,
    CORPUS_INDEX_MANIFESTS.case_law_v8,
    CORPUS_INDEX_MANIFESTS.case_law_v9,
  ]) {
    // The court id alone is a base input of no generation before v10, so the
    // other moves are compared against the same court id.
    for (const input of MOVED_SIGNALS.filter(
      ({ courtId }) => courtId === RANKED_INPUT.courtId,
    )) {
      expect([manifest.generation, fingerprintOf(manifest, input)]).toEqual([
        manifest.generation,
        fingerprintOf(manifest, RANKED_INPUT),
      ]);
    }
    expect([
      manifest.generation,
      fingerprintOf(manifest, { ...RANKED_INPUT, courtId: "sk-court-7" }),
    ]).toEqual([manifest.generation, fingerprintOf(manifest, RANKED_INPUT)]);
  }
});

test("only a decision in an undeclared language carries the mark that a declaration later removes", () => {
  expect(
    undeclaredLanguageFingerprintFields({
      jurisdiction: "CZE",
      language: "de",
    }),
  ).toEqual({ documentLanguage: "undeclared" });
  // Declared, with or without a stemmer: no field, so the fingerprints the
  // census above pins do not move.
  for (const declared of [
    { jurisdiction: "CZE", language: "cs" },
    { jurisdiction: "SVK", language: "cs" },
    { jurisdiction: "EU", language: "bg" },
  ]) {
    expect(undeclaredLanguageFingerprintFields(declared)).toEqual({});
  }
});
