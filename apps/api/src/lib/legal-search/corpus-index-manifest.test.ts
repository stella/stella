import { expect, test } from "bun:test";

import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";

import type { CaseLawIndexGroup } from "@/api/lib/legal-search/case-law-index-groups";
import {
  CASE_LAW_RANKING_SIGNAL_FIELDS,
  CITATION_AUTHORITY_BUCKETS,
} from "@/api/lib/legal-search/case-law-ranking-signals";
import {
  type CorpusIndexConfig,
  DECISION_TERMS_FIELD,
  DECISION_TERMS_PARTIAL_FIELD,
  DECISION_TIMESTAMP_FIELD,
  PASSAGE_COUNT_FIELD,
  PROJECTION_GENERATION_FIELD,
  STEM_FIELD_OF,
} from "@/api/lib/legal-search/corpus-index-config";
import { corpusIndexGroupContractForJurisdiction } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexConfigFromManifest,
  corpusIndexCopyEpochField,
  corpusIndexDecisionTerms,
  corpusIndexGenerationField,
  corpusIndexIdFromManifest,
  corpusIndexManifestCoversJurisdiction,
  corpusIndexManifestDigest,
  corpusIndexManifestIsPartial,
  corpusIndexManifestScopeJurisdictions,
  corpusIndexPassageKind,
  corpusIndexPositionalFields,
  corpusIndexPublisherFields,
  corpusIndexRankingSignals,
  corpusIndexRevisionRetrieval,
  corpusIndexRoute,
  corpusIndexStemFields,
  corpusIndexTextStemField,
  legislationIndexWindowContract,
  requireCorpusIndexIdForManifest,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";

/**
 * A published generation's digest is the identity every projection fingerprint
 * is derived from, so it may never move: a changed digest re-projects the whole
 * corpus. Extend this map with a new generation; edit an entry only for a
 * generation nothing has built.
 */
const EXPECTED_DIGESTS = {
  case_law_v5:
    "7ee1e1bdbc0a1c746407333cac6eba21446d32b0eca461235569eac4197ed0ce",
  case_law_v6:
    "1fc5f09b5471e49a4e5588c9f59c3ce78c08a9aa54b55e5edef168bc315accc8",
  case_law_v7:
    "ca567a8f26fc3c4af987db655943ac46bbde12af27379b927239e795eb16d2d0",
  case_law_v8:
    "f86d63a815b35dbc8dd9de16ad84355ccbf61e5faad64483ca884bb5a9994b65",
  case_law_v9:
    "6c9ecbd88e8026a1f7148a1e45cfca999e4fe94f78c3dab3649c0d5d7dde7db0",
  case_law_v10:
    "b552154b08f6cf191b1d55e94c1213795ee2bb012fad4b0896ca96db7707d3b8",
  case_law_v11:
    "0829aae0ff8c81e794b49c40cf5b09e0e05646e35226696ecf9854816809101c",
  case_law_v12:
    "e5823ae6f0db6d8640b79a1363c1b53d53220f57d81f2104e38b5c56ac0feb95",
  case_law_v13:
    "445eb064327a5b3cc47aee989a378bfe8ce9b428df305182cf6acd3244150fe6",
  legislation_v2:
    "dc252d8635081d8037e7f9b1aca6713181a27390e8eb6dda54139ae6a1e68583",
  legislation_v3:
    "a3a9c8005b8475abc0565d4c9ff7aa41b2e9882a86e7202217789ea02c6aa8d0",
  legislation_v4:
    "e0114426485f1f32b39a00050ac01987c9109c7e626ce0949c27336d2b64e40c",
} as const satisfies Record<keyof typeof CORPUS_INDEX_MANIFESTS, string>;

/** The case-law generations that hold every jurisdiction. */
type CaseLawManifestGeneration = Exclude<
  {
    [
      TGeneration in keyof typeof CORPUS_INDEX_MANIFESTS
    ]: (typeof CORPUS_INDEX_MANIFESTS)[TGeneration]["family"] extends "case_law"
      ? TGeneration
      : never;
  }[keyof typeof CORPUS_INDEX_MANIFESTS],
  "case_law_v9" | "case_law_v12" | "case_law_v13"
>;

/**
 * Every physical index a case-law generation routes a declared jurisdiction
 * to. The counterpart of `EXPECTED_DIGESTS`: that one pins what a generation
 * *is*, this one pins where its rows *go*.
 *
 * Grow-only. Declaring a jurisdiction adds a line per generation and edits
 * none, which is the whole point: a country is added without touching the
 * countries already indexed. Moving or dropping an existing line moves live
 * rows between physical indexes, which no code path can repair, so a line here
 * may never change once its index holds splits.
 *
 * The baseline is literal and the routes it is checked against are derived
 * from `CASE_LAW_INDEX_GROUP_OF`, so a group renamed or reassigned there fails
 * this rather than silently re-pointing a generation.
 */
const EXPECTED_CASE_LAW_ROUTES = {
  case_law_v5: {
    AUT: "aut",
    BRA: "bra",
    COE: "coe",
    ESP: "esp",
    CZE: "cs_sk",
    EU: "eu",
    GBR: "gbr",
    HUN: "hun",
    ITA: "ita",
    POL: "pol",
    SVK: "cs_sk",
    USA: "usa",
  },
  case_law_v6: {
    AUT: "aut",
    BRA: "bra",
    COE: "coe",
    ESP: "esp",
    CZE: "cs_sk",
    EU: "eu",
    GBR: "gbr",
    HUN: "hun",
    ITA: "ita",
    POL: "pol",
    SVK: "cs_sk",
    USA: "usa",
  },
  case_law_v7: {
    AUT: "aut",
    BRA: "bra",
    COE: "coe",
    ESP: "esp",
    CZE: "cs_sk",
    EU: "eu",
    GBR: "gbr",
    HUN: "hun",
    ITA: "ita",
    POL: "pol",
    SVK: "cs_sk",
    USA: "usa",
  },
  case_law_v8: {
    AUT: "aut",
    BRA: "bra",
    COE: "coe",
    ESP: "esp",
    CZE: "cs_sk",
    EU: "eu",
    GBR: "gbr",
    HUN: "hun",
    ITA: "ita",
    POL: "pol",
    SVK: "cs_sk",
    USA: "usa",
  },
  // Czech decisions in the group v9 gave them; SVK keeps `cs_sk`, alone.
  case_law_v10: {
    AUT: "aut",
    BRA: "bra",
    COE: "coe",
    ESP: "esp",
    CZE: "cze",
    EU: "eu",
    GBR: "gbr",
    HUN: "hun",
    ITA: "ita",
    POL: "pol",
    SVK: "cs_sk",
    USA: "usa",
  },
  case_law_v11: {
    AUT: "aut",
    BRA: "bra",
    COE: "coe",
    ESP: "esp",
    CZE: "cze",
    EU: "eu",
    GBR: "gbr",
    HUN: "hun",
    ITA: "ita",
    POL: "pol",
    SVK: "cs_sk",
    USA: "usa",
  },
} as const satisfies Record<
  CaseLawManifestGeneration,
  Record<CaseLawJurisdiction, CaseLawIndexGroup>
>;

test("the final-generation registry is exact and fails closed", () => {
  expect(Object.keys(CORPUS_INDEX_MANIFESTS).toSorted()).toEqual([
    "case_law_v10",
    "case_law_v11",
    "case_law_v12",
    "case_law_v13",
    "case_law_v5",
    "case_law_v6",
    "case_law_v7",
    "case_law_v8",
    "case_law_v9",
    "legislation_v2",
    "legislation_v3",
    "legislation_v4",
  ]);
  expect(requireCorpusIndexManifest("case_law", "case_law_v9")).toBe(
    CORPUS_INDEX_MANIFESTS.case_law_v9,
  );
  expect(requireCorpusIndexManifest("case_law", "case_law_v10")).toBe(
    CORPUS_INDEX_MANIFESTS.case_law_v10,
  );
  expect(requireCorpusIndexManifest("case_law", "case_law_v11")).toBe(
    CORPUS_INDEX_MANIFESTS.case_law_v11,
  );
  expect(requireCorpusIndexManifest("case_law", "case_law_v12")).toBe(
    CORPUS_INDEX_MANIFESTS.case_law_v12,
  );
  expect(requireCorpusIndexManifest("case_law", "case_law_v13")).toBe(
    CORPUS_INDEX_MANIFESTS.case_law_v13,
  );
  expect(requireCorpusIndexManifest("case_law", "case_law_v5")).toBe(
    CORPUS_INDEX_MANIFESTS.case_law_v5,
  );
  expect(requireCorpusIndexManifest("case_law", "case_law_v6")).toBe(
    CORPUS_INDEX_MANIFESTS.case_law_v6,
  );
  expect(requireCorpusIndexManifest("case_law", "case_law_v7")).toBe(
    CORPUS_INDEX_MANIFESTS.case_law_v7,
  );
  expect(requireCorpusIndexManifest("case_law", "case_law_v8")).toBe(
    CORPUS_INDEX_MANIFESTS.case_law_v8,
  );
  expect(requireCorpusIndexManifest("legislation", "legislation_v2")).toBe(
    CORPUS_INDEX_MANIFESTS.legislation_v2,
  );
  expect(requireCorpusIndexManifest("legislation", "legislation_v3")).toBe(
    CORPUS_INDEX_MANIFESTS.legislation_v3,
  );
  expect(requireCorpusIndexManifest("legislation", "legislation_v4")).toBe(
    CORPUS_INDEX_MANIFESTS.legislation_v4,
  );
  expect(() => requireCorpusIndexManifest("case_law", "case_law_v4")).toThrow(
    "Unknown case-law index manifest: case_law_v4",
  );
  expect(() =>
    requireCorpusIndexManifest("legislation", "legislation_v1"),
  ).toThrow("Unknown legislation index manifest: legislation_v1");
});

test("revision retrieval capability follows each manifest mapping", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const field = manifest.projection.projectionRevisionField;
    const mapping = manifest.engine.indexConfig.doc_mapping.field_mappings.find(
      (entry) => entry.name === field,
    );
    expect(mapping).toBeDefined();
    expect(corpusIndexRevisionRetrieval(manifest)).toEqual({
      type: mapping?.stored === true ? "stored" : "query_only",
      field,
    });
  }
  for (const generation of [
    "case_law_v9",
    "case_law_v10",
    "case_law_v11",
    "case_law_v12",
    "case_law_v13",
    "legislation_v4",
  ] as const) {
    expect(
      corpusIndexRevisionRetrieval(CORPUS_INDEX_MANIFESTS[generation]),
    ).toEqual({
      type: "stored",
      field: "projection_revision",
    });
  }
  for (const generation of [
    "case_law_v5",
    "case_law_v6",
    "case_law_v7",
    "case_law_v8",
    "legislation_v2",
    "legislation_v3",
  ] as const) {
    expect(
      corpusIndexRevisionRetrieval(CORPUS_INDEX_MANIFESTS[generation]),
    ).toEqual({
      type: "query_only",
      field: "projection_revision",
    });
  }
  const malformed = {
    ...CORPUS_INDEX_MANIFESTS.case_law_v9,
    engine: {
      ...CORPUS_INDEX_MANIFESTS.case_law_v9.engine,
      indexConfig: {
        ...CORPUS_INDEX_MANIFESTS.case_law_v9.engine.indexConfig,
        doc_mapping: {
          ...CORPUS_INDEX_MANIFESTS.case_law_v9.engine.indexConfig.doc_mapping,
          field_mappings:
            CORPUS_INDEX_MANIFESTS.case_law_v9.engine.indexConfig.doc_mapping.field_mappings.filter(
              (entry) => entry.name !== "projection_revision",
            ),
        },
      },
    },
  } satisfies typeof CORPUS_INDEX_MANIFESTS.case_law_v9;
  expect(() => corpusIndexRevisionRetrieval(malformed)).toThrow(
    "Corpus manifest does not map its projection revision field",
  );
});

test("only the generations since case_law_v13 can move their split target and merge policy without their digest", () => {
  type IndexingSettings = CorpusIndexConfig["indexing_settings"];
  const changes = {
    split_num_docs_target: (settings: IndexingSettings) => {
      settings.split_num_docs_target = 1;
    },
    merge_policy: (settings: IndexingSettings) => {
      settings.merge_policy.maturation_period = "4h";
    },
    commit_timeout_secs: (settings: IndexingSettings) => {
      settings.commit_timeout_secs = 1;
    },
    resources: (settings: IndexingSettings) => {
      settings.resources = { heap_size: 1 };
    },
    docstore_blocksize: (settings: IndexingSettings) => {
      settings.docstore_blocksize = 1;
    },
  };
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const free = Object.entries(changes).flatMap(([name, change]) => {
      const changed = structuredClone(manifest);
      change(changed.engine.indexConfig.indexing_settings);
      expect(changed).not.toEqual(manifest);
      return corpusIndexManifestDigest(changed) ===
        corpusIndexManifestDigest(manifest)
        ? [name]
        : [];
    });
    expect([manifest.generation, free]).toEqual([
      manifest.generation,
      manifest.generation === "case_law_v13" ||
      manifest.generation === "legislation_v4"
        ? ["split_num_docs_target", "merge_policy"]
        : [],
    ]);
  }
});

test("manifest digests pin every semantic array and ignore object key order", () => {
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.case_law_v5)).toBe(
    EXPECTED_DIGESTS.case_law_v5,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.case_law_v6)).toBe(
    EXPECTED_DIGESTS.case_law_v6,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.case_law_v7)).toBe(
    EXPECTED_DIGESTS.case_law_v7,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.case_law_v8)).toBe(
    EXPECTED_DIGESTS.case_law_v8,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.case_law_v9)).toBe(
    EXPECTED_DIGESTS.case_law_v9,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.case_law_v10)).toBe(
    EXPECTED_DIGESTS.case_law_v10,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.case_law_v11)).toBe(
    EXPECTED_DIGESTS.case_law_v11,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.case_law_v12)).toBe(
    EXPECTED_DIGESTS.case_law_v12,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.case_law_v13)).toBe(
    EXPECTED_DIGESTS.case_law_v13,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.legislation_v2)).toBe(
    EXPECTED_DIGESTS.legislation_v2,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.legislation_v3)).toBe(
    EXPECTED_DIGESTS.legislation_v3,
  );
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.legislation_v4)).toBe(
    EXPECTED_DIGESTS.legislation_v4,
  );
  for (const digest of Object.values(EXPECTED_DIGESTS)) {
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
  }

  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v5;
  const rootKeysReordered = {
    route: manifest.route,
    projection: manifest.projection,
    engine: manifest.engine,
    cluster: manifest.cluster,
    generation: manifest.generation,
    family: manifest.family,
    schemaVersion: manifest.schemaVersion,
  } satisfies typeof manifest;
  expect(corpusIndexManifestDigest(rootKeysReordered)).toBe(
    EXPECTED_DIGESTS.case_law_v5,
  );

  const tagOrderChanged = {
    ...manifest,
    engine: {
      ...manifest.engine,
      indexConfig: {
        ...manifest.engine.indexConfig,
        doc_mapping: {
          ...manifest.engine.indexConfig.doc_mapping,
          tag_fields:
            manifest.engine.indexConfig.doc_mapping.tag_fields.toReversed(),
        },
      },
    },
  };
  expect(corpusIndexManifestDigest(tagOrderChanged)).not.toBe(
    EXPECTED_DIGESTS.case_law_v5,
  );
});

test("physical index ids are deployment state, not manifest identity", () => {
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v5;
  const csSkConfig = corpusIndexConfigFromManifest(
    manifest,
    "case_law_v5_cs_sk",
  );
  expect(csSkConfig).toEqual({
    ...manifest.engine.indexConfig,
    index_id: "case_law_v5_cs_sk",
    indexing_settings: {
      ...manifest.engine.indexConfig.indexing_settings,
      merge_policy: {
        ...manifest.engine.indexConfig.indexing_settings.merge_policy,
        maturation_period: "4h",
      },
    },
  });
  expect(corpusIndexConfigFromManifest(manifest, "case_law_v5_pol")).toEqual({
    ...manifest.engine.indexConfig,
    index_id: "case_law_v5_pol",
    indexing_settings: {
      ...manifest.engine.indexConfig.indexing_settings,
      merge_policy: {
        ...manifest.engine.indexConfig.indexing_settings.merge_policy,
        maturation_period: "4h",
      },
    },
  });
  expect(corpusIndexManifestDigest(manifest)).toBe(
    EXPECTED_DIGESTS.case_law_v5,
  );

  csSkConfig.doc_mapping.tag_fields.reverse();
  expect(manifest.engine.indexConfig.doc_mapping.tag_fields).toEqual([
    "jurisdiction",
    "document_type",
    "source",
    "court",
    "language",
  ]);
});

test("every declared jurisdiction routes into every case-law generation", () => {
  expect(Object.keys(EXPECTED_CASE_LAW_ROUTES).toSorted()).toEqual(
    Object.values(CORPUS_INDEX_MANIFESTS)
      .filter(
        (manifest) =>
          manifest.family === "case_law" &&
          !corpusIndexManifestIsPartial(manifest),
      )
      .map((manifest) => manifest.generation)
      .toSorted(),
  );

  for (const [generation, routes] of Object.entries(EXPECTED_CASE_LAW_ROUTES)) {
    const manifest = requireCorpusIndexManifest("case_law", generation);
    // The baseline answers for the whole declared union, so declaring a
    // jurisdiction is not finished until its line is here.
    expect(Object.keys(routes).toSorted()).toEqual(
      [...CASE_LAW_JURISDICTIONS].toSorted(),
    );
    for (const [jurisdiction, group] of Object.entries(routes)) {
      const indexId = `${generation}_${group}`;
      expect([
        corpusIndexIdFromManifest(manifest, jurisdiction),
        requireCorpusIndexIdForManifest(manifest, indexId),
      ]).toEqual([indexId, indexId]);
    }
  }
  // Non-vacuity: the generations were built before Hungary was declared, and
  // it reaches all three without one of them changing.
  expect(
    corpusIndexIdFromManifest(CORPUS_INDEX_MANIFESTS.case_law_v7, "HUN"),
  ).toBe("case_law_v7_hun");
  expect(
    Object.keys(CORPUS_INDEX_MANIFESTS.case_law_v7.route.byJurisdiction),
  ).not.toContain("HUN");
  // Nor was USA, which reaches its own index in every generation as well.
  for (const manifest of [
    CORPUS_INDEX_MANIFESTS.case_law_v5,
    CORPUS_INDEX_MANIFESTS.case_law_v6,
    CORPUS_INDEX_MANIFESTS.case_law_v7,
  ]) {
    expect(corpusIndexIdFromManifest(manifest, "USA")).toBe(
      `${manifest.generation}_usa`,
    );
    expect(Object.keys(manifest.route.byJurisdiction)).not.toContain("USA");
  }
});

test("the groups a generation was created with still route there", () => {
  // A created index holds splits under its own id, so the jurisdictions it was
  // created for may never be re-pointed at another one. The creation topology
  // is part of the digest; this proves the live declaration still agrees with
  // it, which is the property the digest alone cannot state.
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    if (manifest.route.type !== "case_law_group") {
      continue;
    }
    const created = Object.entries(manifest.route.byJurisdiction);
    expect(created.length).toBeGreaterThan(0);
    for (const [jurisdiction, group] of created) {
      expect([
        jurisdiction,
        corpusIndexIdFromManifest(manifest, jurisdiction),
      ]).toEqual([jurisdiction, `${manifest.generation}_${group}`]);
    }
  }
});

test("case-law routing stays closed over the declared union", () => {
  // A stored country code nobody declared a group for would otherwise derive
  // an index of its own that nothing ever created, and the projection would
  // drain into a 404. Legislation routes any valid code by design.
  expect(() =>
    corpusIndexIdFromManifest(CORPUS_INDEX_MANIFESTS.case_law_v5, "ROU"),
  ).toThrow("Undeclared case-law jurisdiction: ROU");
  expect(
    corpusIndexIdFromManifest(CORPUS_INDEX_MANIFESTS.legislation_v2, "HUN"),
  ).toBe("legislation_v2_hun");
  expect(() =>
    corpusIndexIdFromManifest(CORPUS_INDEX_MANIFESTS.legislation_v2, "cz;drop"),
  ).toThrow("Invalid corpus jurisdiction");
});

test("a query routes where the projection writes", () => {
  // Shared index: the clause keeps the query to the scoped jurisdiction.
  expect(corpusIndexRoute(CORPUS_INDEX_MANIFESTS.case_law_v7, "CZE")).toEqual({
    indexId: "case_law_v7_cs_sk",
    jurisdictionClause: "CZE",
  });
  expect(corpusIndexRoute(CORPUS_INDEX_MANIFESTS.case_law_v7, "cze")).toEqual({
    indexId: "case_law_v7_cs_sk",
    jurisdictionClause: "CZE",
  });
  // A single-jurisdiction index is bounded by the index alone.
  expect(corpusIndexRoute(CORPUS_INDEX_MANIFESTS.case_law_v7, "POL")).toEqual({
    indexId: "case_law_v7_pol",
    jurisdictionClause: undefined,
  });
  expect(
    corpusIndexRoute(CORPUS_INDEX_MANIFESTS.case_law_v7, undefined),
  ).toEqual({
    indexId: "case_law_v7_*",
    jurisdictionClause: undefined,
  });
  // Declared after the generation was built: the query names the same index
  // the projection writes to, read off the live group map.
  expect(corpusIndexRoute(CORPUS_INDEX_MANIFESTS.case_law_v7, "HUN")).toEqual({
    indexId: "case_law_v7_hun",
    jurisdictionClause: undefined,
  });
  expect(corpusIndexRoute(CORPUS_INDEX_MANIFESTS.case_law_v7, "USA")).toEqual({
    indexId: "case_law_v7_usa",
    jurisdictionClause: undefined,
  });
  // Off the declared union there is no group, so there is no index to name.
  expect(() =>
    corpusIndexRoute(CORPUS_INDEX_MANIFESTS.case_law_v7, "XXX"),
  ).toThrow("Undeclared case-law jurisdiction: XXX");
  expect(
    corpusIndexRoute(CORPUS_INDEX_MANIFESTS.legislation_v2, "HUN"),
  ).toEqual({
    indexId: "legislation_v2_hun",
    jurisdictionClause: undefined,
  });
});

test("physical route validation is exact for closed and open manifests", () => {
  expect(
    requireCorpusIndexIdForManifest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
      "case_law_v5_cs_sk",
    ),
  ).toBe("case_law_v5_cs_sk");
  // A grouped jurisdiction's own code is not an index: only the group is.
  expect(() =>
    requireCorpusIndexIdForManifest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
      "case_law_v5_cze",
    ),
  ).toThrow("Corpus index id is not a manifest route");
  expect(() =>
    requireCorpusIndexIdForManifest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
      "case_law_v5_rou",
    ),
  ).toThrow("Corpus index id is not a manifest route");
  expect(
    requireCorpusIndexIdForManifest(
      CORPUS_INDEX_MANIFESTS.legislation_v2,
      "legislation_v2_cze",
    ),
  ).toBe("legislation_v2_cze");
  expect(() =>
    requireCorpusIndexIdForManifest(
      CORPUS_INDEX_MANIFESTS.legislation_v2,
      "legislation_v2_CZE",
    ),
  ).toThrow("Corpus index id is not a manifest route");
  expect(() =>
    requireCorpusIndexIdForManifest(
      CORPUS_INDEX_MANIFESTS.legislation_v2,
      "case_law_v5_cze",
    ),
  ).toThrow("Corpus index id is not a manifest route");
});

test("v5 removes stale and repeated physical fields", () => {
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v5;
  const fields = new Map(
    manifest.engine.indexConfig.doc_mapping.field_mappings.map((field) => [
      field.name,
      field,
    ]),
  );
  expect(manifest.engine.binaryVersion).toBe("0.9.0");
  expect(manifest.projection.builderVersion).toBe("case-law-passages-v1");
  expect(manifest.engine.indexConfig.version).toBe("0.9");
  expect(manifest.engine.indexConfig.doc_mapping.mode).toBe("strict");
  expect(manifest.engine.indexConfig.doc_mapping.timestamp_field).toBe(
    "decision_date_ts",
  );
  expect(manifest.engine.indexConfig.doc_mapping.tokenizers).toEqual([
    {
      name: "folded",
      type: "simple",
      filters: ["lower_caser", "ascii_folding", "remove_long"],
    },
  ]);
  expect(fields.get("document_id")).toMatchObject({
    tokenizer: "raw",
    indexed: true,
    stored: true,
    fast: false,
  });
  expect(fields.get("projection_revision")).toMatchObject({
    tokenizer: "raw",
    indexed: true,
    stored: false,
    fast: true,
  });
  expect(fields.get("is_opening")).toEqual({
    name: "is_opening",
    type: "bool",
    indexed: true,
    stored: false,
    fast: false,
  });
  expect(fields.get("title")).toMatchObject({
    tokenizer: "folded",
    indexed: true,
    stored: false,
    fast: false,
  });
  expect(fields.get("text")).toMatchObject({
    tokenizer: "folded",
    indexed: true,
    stored: true,
    fast: false,
  });
  expect(fields.get("anchor_id")).toEqual({
    name: "anchor_id",
    type: "text",
    indexed: false,
    stored: true,
    fast: false,
    fieldnorms: false,
  });
  expect(fields.get("decision_date_ts")).toMatchObject({
    type: "datetime",
    indexed: true,
    stored: false,
    fast: true,
    fast_precision: "seconds",
    output_format: "rfc3339",
  });
  expect(fields.get("decision_year")).toEqual({
    name: "decision_year",
    type: "u64",
    indexed: false,
    stored: false,
    fast: true,
    coerce: true,
    output_format: "number",
  });
  expect(manifest.projection.yearFacetField).toBe("decision_year");
});

/** Per generation, and total so a new generation answers rather than inherits. */
const EXPECTED_DOCSTORE_BLOCKSIZE = {
  case_law_v5: 1_000_000,
  case_law_v6: 1_000_000,
  case_law_v7: 65_536,
  case_law_v8: 65_536,
  case_law_v9: 65_536,
  case_law_v10: 65_536,
  case_law_v11: 65_536,
  case_law_v12: 65_536,
  case_law_v13: 65_536,
  legislation_v2: 1_000_000,
  legislation_v3: 1_000_000,
  legislation_v4: 65_536,
} as const satisfies Record<keyof typeof CORPUS_INDEX_MANIFESTS, number>;

const STABLE_LOG = {
  type: "stable_log",
  merge_factor: 10,
  max_merge_factor: 12,
  min_level_num_docs: 100_000,
} as const;
const BUILT_THROUGH_V7_INDEXING = {
  commit_timeout_secs: 60,
  merge_policy: { ...STABLE_LOG, maturation_period: "4hours" },
  split_num_docs_target: 10_000_000,
} as const;
const V8_INDEXING = {
  commit_timeout_secs: 600,
  merge_policy: { ...STABLE_LOG, maturation_period: "7days" },
  split_num_docs_target: 10_000_000,
} as const;

/** Per generation, and total so a new generation answers rather than inherits. */
const EXPECTED_INDEXING = {
  case_law_v5: BUILT_THROUGH_V7_INDEXING,
  case_law_v6: BUILT_THROUGH_V7_INDEXING,
  case_law_v7: BUILT_THROUGH_V7_INDEXING,
  case_law_v8: V8_INDEXING,
  case_law_v9: V8_INDEXING,
  case_law_v10: V8_INDEXING,
  case_law_v11: V8_INDEXING,
  case_law_v12: V8_INDEXING,
  case_law_v13: V8_INDEXING,
  legislation_v2: BUILT_THROUGH_V7_INDEXING,
  legislation_v3: V8_INDEXING,
  legislation_v4: {
    commit_timeout_secs: 600,
    merge_policy: {
      type: "limit_merge",
      maturation_period: "7days",
      merge_factor: 3,
      max_merge_factor: 12,
      max_merge_ops: 2,
    },
    split_num_docs_target: 25_000,
  },
} as const satisfies Record<
  keyof typeof CORPUS_INDEX_MANIFESTS,
  Pick<
    CorpusIndexConfig["indexing_settings"],
    "commit_timeout_secs" | "merge_policy" | "split_num_docs_target"
  >
>;

test("final manifests make every storage and index cost explicit", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const fields = new Set(
      manifest.engine.indexConfig.doc_mapping.field_mappings.map(
        ({ name }) => name,
      ),
    );
    for (const field of manifest.engine.indexConfig.doc_mapping
      .field_mappings) {
      expect(typeof field.indexed).toBe("boolean");
      expect(typeof field.stored).toBe("boolean");
      expect(typeof field.fast).toBe("boolean");
    }
    for (const absent of [
      "year",
      "seq",
      "heading_path",
      "citation_authority",
      "citation_count",
      "canonical_text_key",
      "canonical_ast_key",
    ]) {
      expect(fields.has(absent)).toBe(false);
    }
    expect(fields.has("chunk_id")).toBe(
      manifest.generation === "case_law_v8" ||
        manifest.generation === "case_law_v9" ||
        manifest.generation === "case_law_v10" ||
        manifest.generation === "case_law_v11" ||
        manifest.generation === "case_law_v12" ||
        manifest.generation === "case_law_v13" ||
        manifest.generation === "legislation_v4",
    );
    expect(manifest.engine.indexConfig.doc_mapping.store_source).toBe(false);
    expect(manifest.engine.indexConfig.doc_mapping.max_num_partitions).toBe(
      200,
    );
    expect(manifest.engine.indexConfig.doc_mapping.index_field_presence).toBe(
      false,
    );
    expect(manifest.engine.indexConfig.doc_mapping.store_document_size).toBe(
      false,
    );
    const indexing = EXPECTED_INDEXING[manifest.generation];
    expect(manifest.engine.indexConfig.indexing_settings).toMatchObject({
      ...indexing,
      docstore_blocksize: EXPECTED_DOCSTORE_BLOCKSIZE[manifest.generation],
      docstore_compression_level: 8,
      resources: { heap_size: 2_000_000_000 },
    });
    expect(manifest.engine.indexConfig.ingest_settings).toEqual({
      min_shards: 1,
    });
    expect(manifest.engine.indexConfig.retention).toBeNull();
    // Exact, over every generation: a hit is a passage and its stored `text`
    // is the excerpt that stands for the match, so a field written to one
    // passage of a document may never be reachable by a bare term. A statute
    // version's title is written to every body passage of it, so a query
    // naming the act and asking about its text matches one passage.
    expect(manifest.engine.indexConfig.search_settings).toEqual({
      default_search_fields:
        manifest.generation === "legislation_v4"
          ? ["title", "text", "passage_title"]
          : ["title", "text"],
    });
  }
});

test("published manifests are immutable snapshots", () => {
  expect(Object.isFrozen(CORPUS_INDEX_MANIFESTS)).toBe(true);
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const tokenizerFilters =
      manifest.engine.indexConfig.doc_mapping.tokenizers.at(0)?.filters;
    expect(Object.isFrozen(manifest)).toBe(true);
    expect(Object.isFrozen(manifest.engine.indexConfig)).toBe(true);
    expect(
      Object.isFrozen(manifest.engine.indexConfig.doc_mapping.field_mappings),
    ).toBe(true);
    expect(
      Object.isFrozen(manifest.engine.indexConfig.doc_mapping.tag_fields),
    ).toBe(true);
    expect(tokenizerFilters).toEqual([
      "lower_caser",
      "ascii_folding",
      "remove_long",
    ]);
    expect(Object.isFrozen(tokenizerFilters)).toBe(true);
  }
});

test("creation topology and tag pruning are part of the manifest", () => {
  const caseLaw = CORPUS_INDEX_MANIFESTS.case_law_v5;
  // The groups this generation's indexes were created for, which is what the
  // digest carries. Where a jurisdiction's rows go is decided live, so Hungary
  // is absent here and routed all the same.
  expect(caseLaw.route).toEqual({
    type: "case_law_group",
    byJurisdiction: {
      AUT: "aut",
      CZE: "cs_sk",
      EU: "eu",
      POL: "pol",
      SVK: "cs_sk",
    },
  });
  expect(caseLaw.engine.indexConfig.doc_mapping.tag_fields).toEqual([
    "jurisdiction",
    "document_type",
    "source",
    "court",
    "language",
  ]);

  const legislation = CORPUS_INDEX_MANIFESTS.legislation_v2;
  // Plane may add a jurisdiction without changing the public routing rule:
  // every legislation jurisdiction always receives its own physical index.
  expect(legislation.route).toEqual({ type: "jurisdiction" });
  expect(legislation.projection.builderVersion).toBe("legislation-document-v1");
  expect(legislation.engine.indexConfig.doc_mapping.mode).toBe("strict");
  expect(legislation.engine.indexConfig.doc_mapping.tag_fields).toEqual([
    "jurisdiction",
    "document_type",
    "source",
    "status",
    "language",
  ]);
});

test("v6 adds the publisher summary and nothing else", () => {
  const v5 = CORPUS_INDEX_MANIFESTS.case_law_v5.engine.indexConfig.doc_mapping;
  const v6 = CORPUS_INDEX_MANIFESTS.case_law_v6.engine.indexConfig.doc_mapping;

  expect(v6.field_mappings.map(({ name }) => name)).toEqual([
    ...v5.field_mappings.map(({ name }) => name),
    "headnote",
    "text_stem",
    "headnote_stem",
  ]);
  expect(v6.field_mappings.at(-3)).toEqual({
    name: "headnote",
    type: "text",
    tokenizer: "folded",
    record: "position",
    fieldnorms: true,
    indexed: true,
    stored: false,
    fast: false,
  });
  expect(v6.mode).toBe("strict");
  expect(v6.tag_fields).toEqual(v5.tag_fields);
  expect(v6.timestamp_field).toBe(v5.timestamp_field);
  expect(CORPUS_INDEX_MANIFESTS.case_law_v6.projection.builderVersion).toBe(
    "case-law-passages-v2",
  );
});

test("v7 gives the publisher's classification a field of its own", () => {
  const v6 = CORPUS_INDEX_MANIFESTS.case_law_v6.engine.indexConfig.doc_mapping;
  const v7 = CORPUS_INDEX_MANIFESTS.case_law_v7.engine.indexConfig.doc_mapping;

  expect(v7.field_mappings.map(({ name }) => name)).toEqual([
    ...v6.field_mappings.map(({ name }) => name),
    "keywords",
  ]);
  // The headnote's mapping, minus the fieldnorms BM25 length normalization
  // runs on: a two-word tag list must not outscore a sentence a publisher
  // wrote, for the same term, on brevity alone.
  expect(v7.field_mappings.at(-1)).toEqual({
    name: "keywords",
    type: "text",
    tokenizer: "folded",
    record: "position",
    fieldnorms: false,
    indexed: true,
    stored: false,
    fast: false,
  });
  expect(v7.mode).toBe("strict");
  expect(v7.tag_fields).toEqual(v6.tag_fields);
  expect(v7.timestamp_field).toBe(v6.timestamp_field);
  expect(CORPUS_INDEX_MANIFESTS.case_law_v7.projection.builderVersion).toBe(
    "case-law-passages-v3",
  );
});

test("v7 carries its own docstore settings and marks the ids fast", () => {
  const v6 = CORPUS_INDEX_MANIFESTS.case_law_v6.engine.indexConfig;
  const v7 = CORPUS_INDEX_MANIFESTS.case_law_v7.engine.indexConfig;

  // Only the block size moves; every other indexing setting is v6's.
  expect(v6.indexing_settings.docstore_blocksize).toBe(1_000_000);
  expect(v7.indexing_settings).toEqual({
    ...v6.indexing_settings,
    docstore_blocksize: 65_536,
  });

  const idFields = (config: typeof v6) =>
    config.doc_mapping.field_mappings.filter((field) =>
      ["document_id", "anchor_id"].includes(field.name),
    );
  // Fast in v7, stored in both, and identical otherwise.
  const v6Ids = idFields(v6);
  const v7Ids = idFields(v7);
  expect(v6Ids.map(({ name, fast, stored }) => [name, fast, stored])).toEqual([
    ["document_id", false, true],
    ["anchor_id", false, true],
  ]);
  expect(v7Ids.map(({ fast }) => fast)).toEqual([true, true]);
  const v7IdsWithoutFast: typeof v6Ids = [];
  for (const field of v7Ids) {
    v7IdsWithoutFast.push({ ...field, fast: false });
  }
  expect(v7IdsWithoutFast).toEqual(v6Ids);

  // Every other field is v6's, `keywords` aside.
  const carriedFields = (config: typeof v6) =>
    config.doc_mapping.field_mappings.filter(
      (field) => !["document_id", "anchor_id", "keywords"].includes(field.name),
    );
  expect(carriedFields(v7)).toEqual(carriedFields(v6));
});

test("v8 adds exact passage identity and records the text stem without positions", () => {
  const v7 = CORPUS_INDEX_MANIFESTS.case_law_v7.engine.indexConfig;
  const v8 = CORPUS_INDEX_MANIFESTS.case_law_v8.engine.indexConfig;

  expect(v8.doc_mapping.field_mappings).toEqual([
    ...v7.doc_mapping.field_mappings.map((field) =>
      field.name === "text_stem"
        ? { ...field, record: "freq" as const }
        : field,
    ),
    {
      name: "chunk_id",
      type: "text",
      tokenizer: "raw",
      indexed: true,
      stored: true,
      fast: false,
      record: "basic",
      fieldnorms: false,
    } as const,
  ]);
  expect({ ...v8.doc_mapping }).toEqual({
    ...v7.doc_mapping,
    field_mappings: v8.doc_mapping.field_mappings,
  });
  expect(CORPUS_INDEX_MANIFESTS.case_law_v8.projection).toEqual({
    ...CORPUS_INDEX_MANIFESTS.case_law_v7.projection,
    builderVersion: "case-law-passages-v4",
  });
  // A phrase may only reach a field that records positions; the query builder
  // reads this set rather than assuming it.
  const v7Positional = corpusIndexPositionalFields(
    CORPUS_INDEX_MANIFESTS.case_law_v7,
  );
  const v8Positional = corpusIndexPositionalFields(
    CORPUS_INDEX_MANIFESTS.case_law_v8,
  );
  expect(v7Positional.has("text_stem")).toBe(true);
  expect(v8Positional.has("text_stem")).toBe(false);
  expect([...v8Positional]).toEqual(
    [...v7Positional].filter((name) => name !== "text_stem"),
  );
  for (const surface of ["title", "text", "headnote", "headnote_stem"]) {
    expect(v8Positional.has(surface)).toBe(true);
  }
});

test("legislation v3 is v2 under the v8 commit window and maturation", () => {
  const v2 = CORPUS_INDEX_MANIFESTS.legislation_v2;
  const v3 = CORPUS_INDEX_MANIFESTS.legislation_v3;
  expect(v3.engine.indexConfig.doc_mapping).toEqual(
    v2.engine.indexConfig.doc_mapping,
  );
  expect(v3.projection).toEqual(v2.projection);
  expect(v3.route).toEqual(v2.route);
  expect(v3.engine.indexConfig.indexing_settings).toEqual({
    ...v2.engine.indexConfig.indexing_settings,
    commit_timeout_secs: 600,
    merge_policy: {
      ...v2.engine.indexConfig.indexing_settings.merge_policy,
      maturation_period: "7days",
    },
  });
});

test("legislation v4 holds the countries it records and no other; earlier generations hold any", () => {
  const { legislation_v3: v3, legislation_v4: v4 } = CORPUS_INDEX_MANIFESTS;
  const countries = ["CZE", "SVK", "USA"] as const;
  expect(corpusIndexManifestScopeJurisdictions(v4)).toEqual(countries);
  expect(corpusIndexManifestScopeJurisdictions(v3)).toBeNull();
  // It may serve the family: every country searched in is one it holds.
  expect(corpusIndexManifestIsPartial(v4)).toBe(false);
  for (const country of PUBLIC_LEGISLATION_COUNTRIES) {
    expect(countries).toContain(country);
  }

  for (const country of countries) {
    const indexId = `legislation_v4_${country.toLowerCase()}`;
    expect(corpusIndexIdFromManifest(v4, country)).toBe(indexId);
    expect(requireCorpusIndexIdForManifest(v4, indexId)).toBe(indexId);
    expect(corpusIndexRoute(v4, country)).toEqual({
      indexId,
      jurisdictionClause: undefined,
    });
  }
  for (const other of ["POL", "ROU"]) {
    const suffix = other.toLowerCase();
    expect(corpusIndexManifestCoversJurisdiction(v4, other)).toBe(false);
    expect(() => corpusIndexIdFromManifest(v4, other)).toThrow("does not hold");
    expect(() =>
      requireCorpusIndexIdForManifest(v4, `legislation_v4_${suffix}`),
    ).toThrow("is not a manifest route");
    expect(corpusIndexManifestCoversJurisdiction(v3, other)).toBe(true);
    expect(corpusIndexIdFromManifest(v3, other)).toBe(
      `legislation_v3_${suffix}`,
    );
  }
});

test("legislation v4 prunes by the last day a text applies and keeps openings and ended texts in splits of their own", () => {
  const v4 = CORPUS_INDEX_MANIFESTS.legislation_v4;
  const { doc_mapping: mapping } = v4.engine.indexConfig;
  expect(mapping.timestamp_field).toBe("valid_until");
  expect(mapping.partition_key).toBe("passage_kind,window_era");
  expect<readonly string[]>(mapping.tag_fields).toEqual([
    "jurisdiction",
    "passage_kind",
    "window_era",
  ]);
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    if (manifest.family === "legislation") {
      expect(legislationIndexWindowContract(manifest)).toEqual(
        manifest === v4 ? v4.projection.window : null,
      );
    }
  }
  const { floor, horizon, ceiling } = v4.projection.window;
  expect([ceiling, horizon, floor].toSorted()).toEqual([
    floor,
    horizon,
    ceiling,
  ]);
});

test("no tokenizer of legislation v4 stems, so one language's rules never reach another's text", () => {
  const { field_mappings: fields, tokenizers } =
    CORPUS_INDEX_MANIFESTS.legislation_v4.engine.indexConfig.doc_mapping;
  for (const { name, type, indexed, tokenizer } of fields) {
    if (type === "text" && indexed) {
      expect([name, tokenizer]).toEqual([
        name,
        expect.stringMatching(/^(?:raw|folded)$/u),
      ]);
    }
  }
  expect(tokenizers.flatMap(({ filters }) => filters)).not.toContain("stemmer");
});

test("only a generation that maps a publisher field reports one", () => {
  expect(
    corpusIndexPublisherFields(CORPUS_INDEX_MANIFESTS.case_law_v5),
  ).toEqual({ kind: "none" });
  // v6 has one field for everything a publisher wrote, and keeps it: changing
  // what a built generation writes would leave two readings of one field
  // inside a single index.
  expect(
    corpusIndexPublisherFields(CORPUS_INDEX_MANIFESTS.case_law_v6),
  ).toEqual({
    kind: "summary",
    summaryField: "headnote",
  });
  expect(
    corpusIndexPublisherFields(CORPUS_INDEX_MANIFESTS.case_law_v7),
  ).toEqual({
    kind: "summary_and_keywords",
    summaryField: "headnote",
    keywordsField: "keywords",
  });
  expect(
    corpusIndexPublisherFields(CORPUS_INDEX_MANIFESTS.case_law_v8),
  ).toEqual(corpusIndexPublisherFields(CORPUS_INDEX_MANIFESTS.case_law_v7));
  expect(
    corpusIndexPublisherFields(CORPUS_INDEX_MANIFESTS.legislation_v2),
  ).toEqual({
    kind: "none",
  });
  expect(
    corpusIndexPublisherFields(CORPUS_INDEX_MANIFESTS.legislation_v3),
  ).toEqual({
    kind: "none",
  });
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const publisher = corpusIndexPublisherFields(manifest);
    const declared = new Set(
      manifest.engine.indexConfig.doc_mapping.field_mappings.map(
        ({ name }) => name,
      ),
    );
    switch (publisher.kind) {
      case "none":
        break;
      case "summary":
        expect(declared.has(publisher.summaryField)).toBe(true);
        break;
      case "summary_and_keywords":
        expect([
          declared.has(publisher.summaryField),
          declared.has(publisher.keywordsField),
        ]).toEqual([true, true]);
        break;
      default:
        publisher satisfies never;
        throw new Error("Unhandled publisher fields");
    }
  }
});

test("v6 keeps the default search fields v5 has", () => {
  // The load-bearing property behind the whole design: a hit is a passage, and
  // its stored `text` is what a reader and the research answer runner are
  // handed as the excerpt that matched. A field written to the opening passage
  // only — the summary, or either stem — must never be reachable by a bare
  // term, or a summary-only match would answer with a passage whose text does
  // not carry the terms. The query builder names those fields explicitly.
  const defaultsOf = (
    generation: "case_law_v5" | "case_law_v6" | "case_law_v7",
  ) =>
    CORPUS_INDEX_MANIFESTS[generation].engine.indexConfig.search_settings
      .default_search_fields;

  expect(defaultsOf("case_law_v6")).toEqual(["title", "text"]);
  expect(defaultsOf("case_law_v6")).toEqual(defaultsOf("case_law_v5"));
  expect(defaultsOf("case_law_v7")).toEqual(defaultsOf("case_law_v6"));
  for (const absent of ["headnote", "keywords", "text_stem", "headnote_stem"]) {
    expect(defaultsOf("case_law_v7")).not.toContain(absent);
  }
});

test("only a generation that maps the stem fields reports them", () => {
  expect(corpusIndexStemFields(CORPUS_INDEX_MANIFESTS.case_law_v5)).toBeNull();
  expect(corpusIndexStemFields(CORPUS_INDEX_MANIFESTS.case_law_v6)).toEqual({
    text: "text_stem",
    publisherSummary: "headnote_stem",
  });
  // v7 stems the same two fields. The classification is a controlled
  // vocabulary matched on the words it is written in, so it carries no stem
  // companion; adding one is a mapping change and therefore a generation.
  expect(corpusIndexStemFields(CORPUS_INDEX_MANIFESTS.case_law_v7)).toEqual({
    text: "text_stem",
    publisherSummary: "headnote_stem",
  });
  expect(corpusIndexStemFields(CORPUS_INDEX_MANIFESTS.case_law_v8)).toEqual({
    text: "text_stem",
    publisherSummary: "headnote_stem",
  });
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const declared = new Set<string>(
      manifest.engine.indexConfig.doc_mapping.field_mappings.map(
        ({ name }) => name,
      ),
    );
    expect([manifest.generation, corpusIndexTextStemField(manifest)]).toEqual([
      manifest.generation,
      declared.has("text_stem") ? "text_stem" : null,
    ]);
    const fields =
      manifest.family === "case_law" ? corpusIndexStemFields(manifest) : null;
    if (fields === null) {
      continue;
    }
    expect([
      declared.has(fields.text),
      declared.has(fields.publisherSummary),
    ]).toEqual([true, true]);
  }
});

test("which language fills a stem field is projection content, not index identity", () => {
  // The stem field *names* are physical schema and are digested. Which
  // algorithm stems the text into them is decided per document and per
  // request, outside the manifest, so changing that mapping changes what a
  // rebuild writes and never what the generation is: the digest every
  // projection fingerprint derives from must not move, or the whole corpus
  // re-projects.
  expect(corpusIndexStemFields(CORPUS_INDEX_MANIFESTS.case_law_v6)).toEqual({
    text: "text_stem",
    publisherSummary: "headnote_stem",
  });
  expect(corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS.case_law_v6)).toBe(
    EXPECTED_DIGESTS.case_law_v6,
  );
});

test("case_law_v9 is a partial generation: Czech decisions in a group of their own", () => {
  const v8 = CORPUS_INDEX_MANIFESTS.case_law_v8;
  const v9 = CORPUS_INDEX_MANIFESTS.case_law_v9;
  expect(corpusIndexManifestIsPartial(v9)).toBe(true);
  expect(corpusIndexManifestScopeJurisdictions(v9)).toEqual(["CZE"]);
  // Every earlier generation holds every jurisdiction.
  for (const manifest of [
    CORPUS_INDEX_MANIFESTS.case_law_v5,
    CORPUS_INDEX_MANIFESTS.case_law_v6,
    CORPUS_INDEX_MANIFESTS.case_law_v7,
    v8,
  ]) {
    expect(corpusIndexManifestIsPartial(manifest)).toBe(false);
    expect(corpusIndexManifestScopeJurisdictions(manifest)).toBeNull();
    for (const jurisdiction of CASE_LAW_JURISDICTIONS) {
      expect(
        corpusIndexManifestCoversJurisdiction(manifest, jurisdiction),
      ).toBe(true);
    }
  }
  // The partial generation holds only what its route records.
  for (const jurisdiction of CASE_LAW_JURISDICTIONS) {
    expect([
      jurisdiction,
      corpusIndexManifestCoversJurisdiction(v9, jurisdiction),
    ]).toEqual([jurisdiction, jurisdiction === "CZE"]);
  }
  expect(corpusIndexManifestCoversJurisdiction(v9, "cze")).toBe(false);

  // Czech decisions are in a group of their own from v9 on, and in the group
  // they were created in before: the serving generations route exactly as
  // they did.
  expect(corpusIndexIdFromManifest(v9, "CZE")).toBe("case_law_v9_cze");
  expect(corpusIndexIdFromManifest(v8, "CZE")).toBe("case_law_v8_cs_sk");
  expect(corpusIndexIdFromManifest(v8, "SVK")).toBe("case_law_v8_cs_sk");
  expect(corpusIndexRoute(v9, "CZE")).toEqual({
    indexId: "case_law_v9_cze",
    jurisdictionClause: undefined,
  });
  expect(corpusIndexRoute(v8, "CZE")).toEqual({
    indexId: "case_law_v8_cs_sk",
    jurisdictionClause: "CZE",
  });
  // The only index id v9 names is the Czech one.
  expect(requireCorpusIndexIdForManifest(v9, "case_law_v9_cze")).toBe(
    "case_law_v9_cze",
  );
  expect(() =>
    requireCorpusIndexIdForManifest(v9, "case_law_v9_cs_sk"),
  ).toThrow("Corpus index id is not a manifest route");
  expect(() => requireCorpusIndexIdForManifest(v9, "case_law_v9_pol")).toThrow(
    "Corpus index id is not a manifest route",
  );

  // It is a new manifest with its own digest, and v8's is untouched. The
  // digest is pinned here once v9 is built.
  expect(corpusIndexManifestDigest(v9)).toMatch(/^[0-9a-f]{64}$/u);
  expect(corpusIndexManifestDigest(v9)).not.toBe(EXPECTED_DIGESTS.case_law_v8);
  expect(corpusIndexManifestDigest(v8)).toBe(EXPECTED_DIGESTS.case_law_v8);
  const v8Fields = v8.engine.indexConfig.doc_mapping.field_mappings;
  const v9Fields = v9.engine.indexConfig.doc_mapping.field_mappings;
  expect(v9Fields).toEqual([
    ...v8Fields.map((field) =>
      field.name === "projection_revision" ? { ...field, stored: true } : field,
    ),
    {
      name: PROJECTION_GENERATION_FIELD,
      type: "text",
      tokenizer: "raw",
      indexed: true,
      stored: false,
      fast: false,
      record: "basic",
      fieldnorms: false,
    },
  ]);
});

test("generation origin filtering follows mapping presence", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const mapped = manifest.engine.indexConfig.doc_mapping.field_mappings.some(
      ({ name }) => name === PROJECTION_GENERATION_FIELD,
    );
    expect(corpusIndexGenerationField(manifest)).toBe(
      mapped ? PROJECTION_GENERATION_FIELD : null,
    );
    expect(mapped).toBe(
      manifest === CORPUS_INDEX_MANIFESTS.case_law_v9 ||
        manifest === CORPUS_INDEX_MANIFESTS.case_law_v12 ||
        manifest === CORPUS_INDEX_MANIFESTS.case_law_v13 ||
        manifest === CORPUS_INDEX_MANIFESTS.legislation_v4,
    );
    if (corpusIndexManifestIsPartial(manifest)) {
      expect(corpusIndexGenerationField(manifest)).not.toBeNull();
    }
  }
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v9;
  expect(
    corpusIndexGenerationField({
      ...manifest,
      engine: {
        ...manifest.engine,
        indexConfig: {
          ...manifest.engine.indexConfig,
          doc_mapping: {
            ...manifest.engine.indexConfig.doc_mapping,
            field_mappings:
              manifest.engine.indexConfig.doc_mapping.field_mappings.filter(
                ({ name }) => name !== PROJECTION_GENERATION_FIELD,
              ),
          },
        },
      },
    }),
  ).toBeNull();
});

test("case_law_v10 is a whole generation with Czech decisions in their own group", () => {
  const v10 = CORPUS_INDEX_MANIFESTS.case_law_v10;
  expect(corpusIndexManifestIsPartial(v10)).toBe(false);
  expect(corpusIndexManifestScopeJurisdictions(v10)).toBeNull();
  for (const jurisdiction of CASE_LAW_JURISDICTIONS) {
    expect(corpusIndexManifestCoversJurisdiction(v10, jurisdiction)).toBe(true);
  }
  // Created for the jurisdictions v8 was, Czech decisions in v9's group.
  expect(v10.route.byJurisdiction).toEqual({
    CZE: "cze",
    EU: "eu",
    HUN: "hun",
    POL: "pol",
    SVK: "cs_sk",
  });
  expect(corpusIndexRoute(v10, "CZE")).toEqual({
    indexId: "case_law_v10_cze",
    jurisdictionClause: undefined,
  });
  // `cs_sk` holds Slovak decisions alone from v9 on, so a Slovak read needs
  // no jurisdiction clause.
  expect(corpusIndexRoute(v10, "SVK")).toEqual({
    indexId: "case_law_v10_cs_sk",
    jurisdictionClause: undefined,
  });
  // The Czech group carries the provision keys, as it does in v9.
  expect(corpusIndexGroupContractForJurisdiction(v10, "CZE").type).toBe(
    "provision_keys_v1",
  );
  expect(corpusIndexGroupContractForJurisdiction(v10, "SVK").type).toBe("base");
  // The settings that let its splits merge.
  expect(v10.engine.indexConfig.indexing_settings).toMatchObject({
    commit_timeout_secs: 600,
    merge_policy: { maturation_period: "7days" },
  });
  // v9's partial-generation marker is not mapped: a whole generation is never
  // read as the attached one.
  expect(corpusIndexGenerationField(v10)).toBeNull();
});

test("only case_law_v10 and later write ranking signals, each a stored field nothing queries", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const fields = new Map(
      manifest.engine.indexConfig.doc_mapping.field_mappings.map((field) => [
        field.name,
        field,
      ]),
    );
    const signals = corpusIndexRankingSignals(manifest);
    if (
      manifest.generation !== "case_law_v10" &&
      manifest.generation !== "case_law_v11" &&
      manifest.generation !== "case_law_v12" &&
      manifest.generation !== "case_law_v13"
    ) {
      expect([manifest.generation, signals]).toEqual([
        manifest.generation,
        null,
      ]);
      for (const name of Object.values(CASE_LAW_RANKING_SIGNAL_FIELDS)) {
        // A statute copy states its passages too, to prove it arrived whole.
        expect([manifest.generation, name, fields.has(name)]).toEqual([
          manifest.generation,
          name,
          manifest.generation === "legislation_v4" &&
            name === PASSAGE_COUNT_FIELD,
        ]);
      }
      continue;
    }
    expect(signals).toEqual({
      version: "case-law-ranking-signals-v1",
      citationAuthorityBuckets: CITATION_AUTHORITY_BUCKETS,
      fields: CASE_LAW_RANKING_SIGNAL_FIELDS,
      storedBaseFields: ["court", "jurisdiction"],
    });
    for (const name of Object.values(CASE_LAW_RANKING_SIGNAL_FIELDS)) {
      expect(fields.get(name)).toMatchObject({
        indexed: false,
        stored: true,
        fast: false,
      });
    }
    // The court keeps its tag mapping and is stored besides.
    expect(fields.get("court")).toMatchObject({
      tokenizer: "raw",
      indexed: true,
      fast: true,
      stored: true,
    });
    expect(fields.get("jurisdiction")).toMatchObject({
      indexed: true,
      fast: true,
      stored: true,
    });
    // Exactly v8's fields otherwise: the signals and the stored revision are
    // the whole of what v10 changes.
    const v8 = new Map(
      CORPUS_INDEX_MANIFESTS.case_law_v8.engine.indexConfig.doc_mapping.field_mappings.map(
        (field) => [field.name, field],
      ),
    );
    for (const [name, field] of v8) {
      if (
        manifest.generation === "case_law_v13" &&
        (name === "case_number" || name === "ecli")
      ) {
        expect([name, fields.has(name)]).toEqual([name, false]);
        continue;
      }
      const stored = ["court", "jurisdiction", "projection_revision"].includes(
        name,
      );
      const { fast } = field;
      expect([name, fields.get(name)]).toEqual([
        name,
        {
          ...field,
          ...(stored ||
          // v13 alone stores the day a copy was written under.
          (manifest.generation === "case_law_v13" &&
            name === DECISION_TIMESTAMP_FIELD)
            ? { stored: true }
            : {}),
          // v13 alone keeps the anchor out of the columnar store.
          fast:
            manifest.generation === "case_law_v13" && name === "anchor_id"
              ? false
              : fast,
        },
      ]);
    }
    expect(fields.size).toBe(
      v8.size +
        Object.keys(CASE_LAW_RANKING_SIGNAL_FIELDS).length +
        // v11 adds the decision's terms and their mark; v12 and v13 also the
        // partial generation's origin marker; v13 the passage kind and the
        // copy's epoch, less the two identifiers.
        { case_law_v10: 0, case_law_v11: 2, case_law_v12: 3, case_law_v13: 3 }[
          manifest.generation
        ],
    );
  }
});

test("case_law_v11 is v10 plus the decision's terms on a text_stem mapping", () => {
  const v10 = CORPUS_INDEX_MANIFESTS.case_law_v10;
  const v11 = CORPUS_INDEX_MANIFESTS.case_law_v11;
  const v10Fields = v10.engine.indexConfig.doc_mapping.field_mappings;
  const v11Fields = v11.engine.indexConfig.doc_mapping.field_mappings;
  const textStem = v10Fields.find(({ name }) => name === STEM_FIELD_OF.text);
  expect(textStem).toMatchObject({ record: "freq", fieldnorms: true });
  // v10's mapping, unchanged and in order, then the two new fields.
  expect<unknown[]>(v11Fields.slice(0, v10Fields.length)).toEqual([
    ...v10Fields,
  ]);
  expect<unknown[]>(v11Fields.slice(v10Fields.length)).toEqual([
    { ...textStem, name: DECISION_TERMS_FIELD },
    {
      name: DECISION_TERMS_PARTIAL_FIELD,
      type: "bool",
      indexed: true,
      stored: true,
      fast: false,
    },
  ]);
  expect(v11.engine.indexConfig.doc_mapping.mode).toBe("strict");
  // Opening passages in splits of their own: the one other mapping change.
  const {
    field_mappings: _v11Fields,
    partition_key: partitionKey,
    ...v11Mapping
  } = v11.engine.indexConfig.doc_mapping;
  const { field_mappings: _v10Fields, ...v10Mapping } =
    v10.engine.indexConfig.doc_mapping;
  expect(partitionKey).toBe("is_opening");
  expect(v11Mapping).toEqual(v10Mapping);
  expect(v11.engine.indexConfig.search_settings).toEqual(
    v10.engine.indexConfig.search_settings,
  );
  expect(v11.engine.indexConfig.indexing_settings).toEqual(
    v10.engine.indexConfig.indexing_settings,
  );
  expect(v11.route).toEqual(v10.route);
  const { builderVersion, decisionTerms, ...projection } = v11.projection;
  const { builderVersion: v10BuilderVersion, ...v10Projection } =
    v10.projection;
  expect([builderVersion, v10BuilderVersion]).toEqual([
    "case-law-passages-v6",
    "case-law-passages-v5",
  ]);
  expect(projection).toEqual(v10Projection);
  expect(decisionTerms).toEqual({
    field: DECISION_TERMS_FIELD,
    partialField: DECISION_TERMS_PARTIAL_FIELD,
    openingPassages: "own_splits",
  });
  for (const jurisdiction of CASE_LAW_JURISDICTIONS) {
    expect(corpusIndexRoute(v11, jurisdiction).indexId).toBe(
      corpusIndexRoute(v10, jurisdiction).indexId.replace(
        "case_law_v10_",
        "case_law_v11_",
      ),
    );
    expect(
      corpusIndexGroupContractForJurisdiction(v11, jurisdiction).type,
    ).toBe(corpusIndexGroupContractForJurisdiction(v10, jurisdiction).type);
  }
});

test("only a generation that maps the decision's terms names them", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const mapped = new Set(
      manifest.engine.indexConfig.doc_mapping.field_mappings.map(
        ({ name }) => name,
      ),
    );
    const decisionTerms = corpusIndexDecisionTerms(manifest);
    expect([
      manifest.generation,
      mapped.has(DECISION_TERMS_FIELD),
      mapped.has(DECISION_TERMS_PARTIAL_FIELD),
    ]).toEqual([
      manifest.generation,
      decisionTerms !== null,
      decisionTerms !== null,
    ]);
  }
  expect(corpusIndexDecisionTerms(CORPUS_INDEX_MANIFESTS.case_law_v11)).toEqual(
    {
      field: DECISION_TERMS_FIELD,
      partialField: DECISION_TERMS_PARTIAL_FIELD,
      openingPassages: "own_splits",
    },
  );
});

test("case_law_v12 is v11 with opening passages sharing splits, for Czech decisions only", () => {
  const v11 = CORPUS_INDEX_MANIFESTS.case_law_v11;
  const v12 = CORPUS_INDEX_MANIFESTS.case_law_v12;
  const { partition_key: v11Key, ...v11Mapping } =
    v11.engine.indexConfig.doc_mapping;
  expect(v11Key).toBe("is_opening");
  expect("partition_key" in v12.engine.indexConfig.doc_mapping).toBe(false);
  // v11's mapping plus the origin marker every partial generation carries; a
  // raw field, so the decision's terms score on the same statistics.
  const { field_mappings: v12Fields, ...v12Mapping } =
    v12.engine.indexConfig.doc_mapping;
  const { field_mappings: v11FieldList, ...v11Rest } = v11Mapping;
  expect(v12Mapping).toEqual(v11Rest);
  expect(v12Fields).toEqual([
    ...v11FieldList,
    expect.objectContaining({
      name: PROJECTION_GENERATION_FIELD,
      tokenizer: "raw",
    }),
  ]);
  expect(corpusIndexGenerationField(v12)).toBe(PROJECTION_GENERATION_FIELD);
  const { doc_mapping: _v11DocMapping, ...v11Settings } =
    v11.engine.indexConfig;
  const { doc_mapping: _v12DocMapping, ...v12Settings } =
    v12.engine.indexConfig;
  expect(v12Settings).toEqual(v11Settings);
  const { decisionTerms: v11Terms, ...v11Projection } = v11.projection;
  const { decisionTerms: v12Terms, ...v12Projection } = v12.projection;
  expect(v12Projection).toEqual(v11Projection);
  expect(v12Terms).toEqual({ ...v11Terms, openingPassages: "shared_splits" });
  // A partial generation: Czech decisions alone, in v11's Czech group.
  expect(corpusIndexManifestIsPartial(v12)).toBe(true);
  expect(corpusIndexManifestScopeJurisdictions(v12)).toEqual(["CZE"]);
  expect(corpusIndexRoute(v12, "CZE").indexId).toBe("case_law_v12_cze");
  expect(corpusIndexGroupContractForJurisdiction(v12, "CZE").type).toBe(
    "provision_keys_v1",
  );
});

test("case_law_v13 is v11 for United States decisions, split and tagged by passage kind", () => {
  const v11 = CORPUS_INDEX_MANIFESTS.case_law_v11;
  const v13 = CORPUS_INDEX_MANIFESTS.case_law_v13;
  const {
    field_mappings: v13Fields,
    tag_fields: v13Tags,
    partition_key: v13Key,
    ...v13Mapping
  } = v13.engine.indexConfig.doc_mapping;
  const {
    field_mappings: v11Fields,
    tag_fields: _v11Tags,
    partition_key: _v11Key,
    ...v11Mapping
  } = v11.engine.indexConfig.doc_mapping;
  expect(v13Mapping).toEqual(v11Mapping);
  // The engine tags raw text and never a boolean, so the kind is what lets an
  // opening query skip the splits of body passages.
  expect(v13Key).toBe("passage_kind");
  expect<readonly string[]>(v13Tags).toEqual(["passage_kind"]);
  // v11's mapping in order without the two fields no query names, the anchor
  // out of the columnar store and the timestamp on every hit, then what only
  // v13 carries.
  const kept = v11Fields.filter(
    ({ name }) => name !== "case_number" && name !== "ecli",
  );
  expect(kept).toHaveLength(v11Fields.length - 2);
  const changed = new Map([
    ["anchor_id", { fast: false }],
    [DECISION_TIMESTAMP_FIELD, { stored: true }],
  ]);
  expect<unknown[]>(v13Fields.slice(0, kept.length)).toEqual(
    kept.map((field) => ({ ...field, ...changed.get(field.name) })),
  );
  expect(v13Fields.slice(kept.length)).toEqual([
    expect.objectContaining({
      name: PROJECTION_GENERATION_FIELD,
      tokenizer: "raw",
    }),
    expect.objectContaining({
      name: "passage_kind",
      type: "text",
      tokenizer: "raw",
      indexed: true,
      stored: true,
    }),
    expect.objectContaining({
      name: "epoch",
      type: "u64",
      indexed: true,
      stored: true,
      fast: true,
    }),
  ]);
  const { doc_mapping: _v11DocMapping, ...v11Settings } =
    v11.engine.indexConfig;
  const { doc_mapping: _v13DocMapping, ...v13Settings } =
    v13.engine.indexConfig;
  expect(v13Settings).toEqual(v11Settings);
  const { builderVersion, passageKind, copyEpochField, ...v13Projection } =
    v13.projection;
  const { builderVersion: _v11BuilderVersion, ...v11Projection } =
    v11.projection;
  expect(v13Projection).toEqual(v11Projection);
  expect(builderVersion).toBe("case-law-passages-v7");
  expect(passageKind).toEqual({
    field: "passage_kind",
    values: { opening: "opening", body: "body" },
  });
  expect(copyEpochField).toBe("epoch");
  // Built by an engine build of its own.
  expect([v11.engine.binaryVersion, v13.engine.binaryVersion]).toEqual([
    "0.9.0",
    "0.9.3",
  ]);
  // A partial generation: US decisions alone, in the group they hold in
  // every generation, with the keys of the provisions they cite.
  expect(corpusIndexManifestIsPartial(v13)).toBe(true);
  expect(corpusIndexManifestScopeJurisdictions(v13)).toEqual(["USA"]);
  expect(corpusIndexManifestCoversJurisdiction(v13, "USA")).toBe(true);
  expect(corpusIndexManifestCoversJurisdiction(v13, "CZE")).toBe(false);
  expect(corpusIndexRoute(v13, "USA").indexId).toBe("case_law_v13_usa");
  const usa = corpusIndexGroupContractForJurisdiction(v13, "USA");
  expect(usa.type).toBe("provision_keys_v1");
  expect(() => corpusIndexConfigFromManifest(v13, "case_law_v13_usa")).toThrow(
    "provision_keys_v1 group contract",
  );
});

test("every mapped passage kind is the raw text the engine can tag and partition by", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const passageKind = corpusIndexPassageKind(manifest);
    const copyEpochField = corpusIndexCopyEpochField(manifest);
    const fields = new Map(
      manifest.engine.indexConfig.doc_mapping.field_mappings.map((field) => [
        field.name,
        field,
      ]),
    );
    expect([
      manifest.generation,
      fields.has("passage_kind"),
      fields.has("epoch"),
    ]).toEqual([
      manifest.generation,
      passageKind !== null,
      copyEpochField !== null,
    ]);
    for (const tag of manifest.engine.indexConfig.doc_mapping.tag_fields) {
      expect([manifest.generation, tag, fields.get(tag)]).toEqual([
        manifest.generation,
        tag,
        expect.objectContaining({
          type: "text",
          tokenizer: "raw",
          indexed: true,
        }),
      ]);
    }
    // Case-law reads spanning generations select opening passages by the
    // flag, so every case-law index keeps it. A statute read asks one
    // generation, by its own opening clause.
    if (manifest.generation === "legislation_v4") {
      expect(fields.has("is_opening")).toBe(false);
    } else {
      expect(fields.get(manifest.projection.openingField)).toMatchObject({
        type: "bool",
        indexed: true,
      });
    }
  }
});

test("the US group composes its court partition with the opening partition", () => {
  const v10 = corpusIndexGroupContractForJurisdiction(
    CORPUS_INDEX_MANIFESTS.case_law_v10,
    "USA",
  );
  const v11 = corpusIndexGroupContractForJurisdiction(
    CORPUS_INDEX_MANIFESTS.case_law_v11,
    "USA",
  );
  expect(v10.type).toBe("court_partition_v1");
  expect(v11.type).toBe("court_partition_v1");
  expect(v10.indexConfig.doc_mapping.partition_key).toBe("court_partition");
  // Court first, then the opening flag: 16 courts x 2 = 32 partitions, inside
  // the engine's bound of 200.
  expect(v11.indexConfig.doc_mapping.partition_key).toBe(
    "court_partition,is_opening",
  );
  expect(v11.indexConfig.doc_mapping.max_num_partitions).toBe(200);
  expect(16 * 2).toBeLessThan(200);
  // A base group of v11 keeps the manifest's own key.
  expect(
    corpusIndexGroupContractForJurisdiction(
      CORPUS_INDEX_MANIFESTS.case_law_v11,
      "HUN",
    ).indexConfig.doc_mapping.partition_key,
  ).toBe("is_opening");
});
