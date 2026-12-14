import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import {
  admitCorpusIndexWrites,
  caseLawManifestGroups,
  corpusIndexGroupConfig,
  type CorpusIndexGroupContract,
  resolveCorpusIndexGroupContract,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexContractDigest,
  type CorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";

/**
 * Every configuration a declared generation creates an index with, read back
 * from every engine build in use.
 *
 * The attestation refuses any setting the contract does not name, so an engine
 * build that reports one more default, or renders a value differently, is
 * refused for every index. That has to show here. The runner starts the builds
 * in order over one metastore and runs this file once on each: a later build
 * also reads the indexes an earlier one created.
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

const ENGINE_TIMEOUT_MS = 60_000;

const client = getCorpusIndexClient("q09");

/** Legislation holds an index per jurisdiction, all under one configuration. */
const LEGISLATION_GROUP = "cze";

const groupsOf = (manifest: CorpusIndexManifest): readonly string[] => {
  switch (manifest.family) {
    case "case_law":
      return caseLawManifestGroups(manifest);
    case "legislation":
      return [LEGISLATION_GROUP];
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

/** One group of each configuration the generation creates indexes with. */
const shapesOf = (
  manifest: CorpusIndexManifest,
): CorpusIndexGroupContract[] => [
  ...new Map(
    groupsOf(manifest).map((indexGroup) => {
      const contract = resolveCorpusIndexGroupContract({
        manifest,
        indexGroup,
      });
      return [corpusIndexContractDigest(contract.indexConfig), contract];
    }),
  ).values(),
];

const SHAPES = Object.values(CORPUS_INDEX_MANIFESTS)
  .flatMap(shapesOf)
  .map((contract) => ({
    name: `${contract.indexId} (${contract.type})`,
    contract,
  }));

describe.skipIf(!runEngineTests)("the configuration of", () => {
  const stage = Number(process.env["STELLA_CORPUS_ENGINE_TEST_STAGE"] ?? 0);

  // timeout: creates indexes on a real engine.
  // Each shape uses a distinct indexId, so attestations run concurrently via
  // Promise.all (fetch-global-guard's onTestFinished disallows test.concurrent).
  test(
    "every declared generation configuration is admitted as the engine reports it",
    async () => {
      await Promise.all(
        SHAPES.map(async ({ name, contract }) => {
          const { indexId, manifest } = contract;
          const admission = async () =>
            await admitCorpusIndexWrites({
              client,
              manifest,
              indexId,
              observer: "unobserved",
            });
          if (stage > 0) {
            // Created by the build before this one.
            expect(await admission(), name).toEqual({ type: "admitted" });
            (await client.deleteIndex(indexId, "unobserved")).unwrap();
          }
          expect(await admission(), name).toMatchObject({ type: "refused" });
          (
            await client.createIndex(
              corpusIndexGroupConfig(contract),
              "unobserved",
            )
          ).unwrap();
          expect(await admission(), name).toEqual({ type: "admitted" });
        }),
      );
    },
    ENGINE_TIMEOUT_MS,
  );
});
