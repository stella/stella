import { expect, test } from "bun:test";

import {
  CORPUS_FAMILIES,
  CORPUS_INDEX_GENERATION_MAX_LENGTH,
  CORPUS_INDEX_GENERATION_STATUSES,
  corpusIndexClusterForGeneration,
  isCorpusGeneration,
  parseCorpusFamily,
  parseCorpusIndexGenerationStatus,
  parseQuickwitCluster,
  QUICKWIT_CLUSTERS,
  requireQuickwitCluster,
} from "@/api/lib/legal-search/corpus-generation-contract";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";

test("closed corpus and cluster values parse without a fallback", () => {
  for (const family of CORPUS_FAMILIES) {
    expect(parseCorpusFamily(family)).toBe(family);
  }
  for (const cluster of QUICKWIT_CLUSTERS) {
    expect(parseQuickwitCluster(cluster)).toBe(cluster);
    expect(requireQuickwitCluster(cluster)).toBe(cluster);
  }
  for (const status of CORPUS_INDEX_GENERATION_STATUSES) {
    expect(parseCorpusIndexGenerationStatus(status)).toBe(status);
  }

  expect(parseCorpusFamily("judgments")).toBeNull();
  expect(parseQuickwitCluster("https://internal.example")).toBeNull();
  expect(parseCorpusIndexGenerationStatus("ready")).toBeNull();
  expect(() => requireQuickwitCluster("quickwit_10")).toThrow(
    "Unknown Quickwit cluster reference",
  );
});

test("generation names belong to exactly their declared family", () => {
  expect(isCorpusGeneration("case_law", "case_law_v5")).toBe(true);
  expect(isCorpusGeneration("legislation", "legislation_v2")).toBe(true);
  expect(isCorpusGeneration("case_law", "legislation_v2")).toBe(false);
  expect(isCorpusGeneration("legislation", "case_law_v5")).toBe(false);
  expect(isCorpusGeneration("case_law", "case_law_v0")).toBe(false);
  expect(isCorpusGeneration("case_law", "case_law_v5_preview")).toBe(false);
  expect(
    isCorpusGeneration(
      "case_law",
      `case_law_v${"1".repeat(CORPUS_INDEX_GENERATION_MAX_LENGTH)}`,
    ),
  ).toBe(false);
});

test("every deployable generation selects one explicit Quickwit cluster", () => {
  expect(corpusIndexClusterForGeneration("case_law", "case_law_v5")).toBe(
    "q09",
  );
  expect(corpusIndexClusterForGeneration("case_law", "case_law_v6")).toBe(
    "q09",
  );
  expect(corpusIndexClusterForGeneration("case_law", "case_law_v7")).toBe(
    "q09",
  );
  expect(corpusIndexClusterForGeneration("case_law", "case_law_v8")).toBe(
    "q09",
  );
  expect(corpusIndexClusterForGeneration("case_law", "case_law_v9")).toBe(
    "q09",
  );
  expect(corpusIndexClusterForGeneration("case_law", "case_law_v10")).toBe(
    "q09",
  );
  expect(corpusIndexClusterForGeneration("case_law", "case_law_v11")).toBe(
    "q09",
  );
  expect(corpusIndexClusterForGeneration("case_law", "case_law_v12")).toBe(
    "q09",
  );
  expect(corpusIndexClusterForGeneration("case_law", "case_law_v13")).toBe(
    "q09",
  );
  expect(corpusIndexClusterForGeneration("legislation", "legislation_v2")).toBe(
    "q09",
  );
  expect(corpusIndexClusterForGeneration("legislation", "legislation_v3")).toBe(
    "q09",
  );
  // A well-formed name the contract does not declare routes nowhere rather
  // than to a default.
  expect(() =>
    corpusIndexClusterForGeneration("case_law", "case_law_v2"),
  ).toThrow("Unknown case_law corpus index generation");
  expect(() =>
    corpusIndexClusterForGeneration("case_law", "case_law_v14"),
  ).toThrow("Unknown case_law corpus index generation");
  expect(() =>
    corpusIndexClusterForGeneration("legislation", "legislation_v1"),
  ).toThrow("Unknown legislation corpus index generation");
});

test("every manifest generation selects its declared cluster", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    expect(
      corpusIndexClusterForGeneration(manifest.family, manifest.generation),
    ).toBe(manifest.cluster);
  }
});
