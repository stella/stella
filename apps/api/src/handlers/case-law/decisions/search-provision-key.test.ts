import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  searchCorpusIndexDecisions,
  servedProvisionIndexFilter,
} from "@/api/handlers/case-law/decisions/search";
import { narrowingFilters } from "@/api/handlers/case-law/decisions/search-interpretation";
import {
  provisionFilterRefusal,
  provisionFilterUnavailable,
  provisionKeyFilterOf,
  showsUnjudgedCopy,
} from "@/api/handlers/case-law/decisions/search-provision-key";
import { createSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { readUsProvisionFilter } from "@/api/lib/case-law/us-provision-filter";
import { CorpusServingGenerationAbsentError } from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  corpusIndexGroupContractForJurisdiction,
  corpusIndexReadTarget,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  type CorpusIndexManifest,
  corpusIndexManifestCoversJurisdiction,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { corpusIndexProvisionKeysField } from "@/api/lib/legal-search/corpus-index-read-contract";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const COUNTRY = "USA";

const keyOf = (provision: string): string => {
  const read = readUsProvisionFilter(provision);
  return read.type === "resolved" ? read.key : panic(read.reason);
};

const targetOf = (manifest: CorpusIndexManifest) => {
  const groups = new Set([
    corpusIndexGroupContractForJurisdiction(manifest, COUNTRY).indexGroup,
  ]);
  const resolution = corpusIndexReadTarget({
    manifest,
    jurisdiction: COUNTRY,
    attestedGroups: groups,
    enrolledGroups: groups,
  });
  return resolution.type === "ready"
    ? resolution.target
    : panic("Expected the group to be ready");
};

/** A search that fails the test if it reads a row or ranks anything. */
const search = async (manifest: CorpusIndexManifest, provisionKey: string) =>
  await searchCorpusIndexDecisions({
    body: { country: COUNTRY, query: "disparate treatment", provisionKey },
    caseLawDb: asTestRaw<CaseLawPublicReadDb>(async () =>
      panic("A refused search read the database"),
    ),
    observer: "unobserved",
    dependencies: {
      loadCourtWeights: async () => courtWeightMapFromSeed(),
      readSourceRegistry: async () => panic("A refused search read sources"),
      readServingTarget: async () =>
        Result.ok({
          ...targetOf(manifest),
          manifest,
          serving: {
            family: "case_law",
            generation: manifest.generation,
            cluster: manifest.cluster,
          },
        }),
    },
  });

describe("a provision key on a search", () => {
  const caseLaw = Object.values(CORPUS_INDEX_MANIFESTS).filter(
    (manifest) =>
      manifest.family === "case_law" &&
      corpusIndexManifestCoversJurisdiction(manifest, COUNTRY),
  );
  const withoutKeys = caseLaw.filter(
    (manifest) =>
      corpusIndexProvisionKeysField(targetOf(manifest).contract) === null,
  );

  test("the contracts decide which generations hold United States keys", () => {
    const generations = withoutKeys.map(({ generation }) => generation);
    expect(generations).toContain(
      CORPUS_INDEX_MANIFESTS.case_law_v11.generation,
    );
    expect(generations).not.toContain(
      CORPUS_INDEX_MANIFESTS.case_law_v13.generation,
    );
  });

  test.each(withoutKeys)(
    "$generation refuses it before any read",
    async (manifest) => {
      const answer = await search(manifest, keyOf("42 U.S.C. § 2000e-2(a)(1)"));
      expect(answer).toEqual(provisionFilterUnavailable(COUNTRY));
    },
  );

  test("a link filter is refused where only the index holds the citations", () => {
    const provision = { work: "42 U.S.C. 1983", anchor: "s1983" };
    const { contract } = targetOf(CORPUS_INDEX_MANIFESTS.case_law_v13);
    expect(
      provisionFilterRefusal({ country: COUNTRY, provision }, contract),
    ).toEqual(provisionFilterUnavailable(COUNTRY));
    // Recorded links answer it whatever the index maps.
    expect(
      provisionFilterRefusal({ country: "CZE", provision }, null),
    ).toBeNull();
  });

  test("the filter a provision search runs with: none without a provision or a served target", () => {
    const keyed = targetOf(CORPUS_INDEX_MANIFESTS.case_law_v13);
    // No provision and no key: the owner names no filter over any contract.
    expect(
      provisionKeyFilterOf({ country: COUNTRY }, keyed.contract),
    ).toBeUndefined();
    const provision = { work: "89/2012 Sb.", anchor: "par_2910" };
    const czeTarget = (manifest: CorpusIndexManifest) => {
      const groups = new Set([
        corpusIndexGroupContractForJurisdiction(manifest, "CZE").indexGroup,
      ]);
      const resolution = corpusIndexReadTarget({
        manifest,
        jurisdiction: "CZE",
        attestedGroups: groups,
        enrolledGroups: groups,
      });
      return resolution.type === "ready"
        ? {
            ...resolution.target,
            manifest,
            serving: {
              family: "case_law" as const,
              generation: manifest.generation,
              cluster: manifest.cluster,
            },
          }
        : panic("Expected the Czech group to be ready");
    };
    const served = Result.ok(czeTarget(CORPUS_INDEX_MANIFESTS.case_law_v11));
    expect(
      servedProvisionIndexFilter(served, { jurisdiction: "CZE", provision }),
    ).toMatchObject({ type: "section" });
    // A failed read leaves the provision to the links, as the search does.
    expect(
      servedProvisionIndexFilter(
        Result.err(
          new CorpusServingGenerationAbsentError({
            message: "No serving corpus generation: case_law",
            family: "case_law",
          }),
        ),
        { jurisdiction: "CZE", provision },
      ),
    ).toBeNull();
  });

  test("a search without one index refuses a key and nothing else", () => {
    expect(
      provisionFilterRefusal(
        { country: COUNTRY, provisionKey: keyOf("17 U.S.C. 107") },
        null,
      ),
    ).toEqual(provisionFilterUnavailable(COUNTRY));
    expect(provisionFilterRefusal({ country: COUNTRY }, null)).toBeNull();
  });

  test("an empty page can name it as the filter to drop", () => {
    expect(
      narrowingFilters({
        country: COUNTRY,
        query: "disparate treatment",
        provisionKey: keyOf("17 U.S.C. 107"),
      }),
    ).toEqual(["provision"]);
  });
});

test("a page narrowed by a key shows only the copies the key was found on", () => {
  const filter = {
    field: "provision_keys",
    key: "42 U.S.C. 1983|s1983",
    type: "named",
  } as const;
  const [judgedAt, refreshed] = [
    createSafeId<"corpusIndexProjectionIntent">(),
    createSafeId<"corpusIndexProjectionIntent">(),
  ];
  const judged = new Map([["decision", judgedAt]]);
  const showing = (appliedRevision: typeof judgedAt | null, id = "decision") =>
    showsUnjudgedCopy({
      filter,
      judged,
      shown: new Map([[id, { appliedRevision }]]),
    });
  expect(showing(judgedAt)).toBe(false);
  expect(showing(refreshed)).toBe(true);
  // Its country is served by an index that holds no copy of it.
  expect(showing(null)).toBe(true);
  expect(showing(judgedAt, "never asked about")).toBe(true);
  expect(
    showsUnjudgedCopy({
      filter: undefined,
      judged: new Map(),
      shown: new Map([["decision", { appliedRevision: refreshed }]]),
    }),
  ).toBe(false);
  // A section's key, which the recorded links prove again, is not asked.
  for (const type of ["section", "narrowing"] as const) {
    expect(
      showsUnjudgedCopy({
        filter: { ...filter, type },
        judged: new Map(),
        shown: new Map([["decision", { appliedRevision: refreshed }]]),
      }),
    ).toBe(false);
  }
});
