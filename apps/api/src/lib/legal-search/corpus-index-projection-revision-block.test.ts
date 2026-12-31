import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import { LEGISLATION_SINGLE_DOCUMENT_MAX_BYTES } from "@/api/lib/legal-search/corpus-index-projection-builder";
import { CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL } from "@/api/lib/legal-search/corpus-index-projection-contract";
import { legislationProjectionInputFromCanonical } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import type { CorpusProjectionMaterial } from "@/api/lib/legal-search/corpus-index-projection-materials";
import {
  countLegislationCut,
  emptyLegislationCutCounts,
  loadCorpusProjectionRevisionBlock,
} from "@/api/lib/legal-search/corpus-index-projection-revision-block";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";

const MANIFEST = CORPUS_INDEX_MANIFESTS.legislation_v4;
const DOCUMENT_ID = "0198e331-e578-7000-8000-00000000d001";

const MATERIAL: CorpusProjectionMaterial = {
  family: "legislation",
  manifest: MANIFEST,
  input: legislationProjectionInputFromCanonical({
    documentId: toSafeId<"legislationDocument">(DOCUMENT_ID),
    sourceId: toSafeId<"legislationSource">(
      "0198e331-e578-7000-8000-00000000d002",
    ),
    jurisdiction: "CZE",
    language: "cs",
    documentType: "act",
    contentHash: "a".repeat(64),
    title: "Občanský zákoník",
    status: "current",
    effectiveDate: "2014-01-01",
    versionValidFrom: "2014-01-01",
    versionValidTo: null,
    eli: "eli/cz/sb/2012/89",
    sourceDescriptor: null,
    ...EFFECTIVE_CONSOLIDATION,
  }),
  projectionEpoch: 1n,
  textS3Key: "legal-corpus/documents/jurisdiction=CZE/synthetic/text.zst",
  astS3Key: null,
  lease: {
    intentId: toSafeId<"corpusIndexProjectionIntent">(
      "0198e331-e578-7000-8000-00000000d003",
    ),
    family: "legislation",
    generation: MANIFEST.generation,
    entityId: DOCUMENT_ID,
    epoch: 1n,
    fingerprint: "f".repeat(64),
    indexId: "legislation_v4_cze",
    leaseToken: "lease",
    leaseExpiresAt: new Date("2030-01-01T00:00:00Z"),
    appendRequestCap: CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL,
  },
};

test("a build counts the acts written in several documents, apart by what cut them", async () => {
  const word = "ustanovení ";
  const textOf = (share: number) =>
    word.repeat(
      Math.ceil(
        (LEGISLATION_SINGLE_DOCUMENT_MAX_BYTES * share) /
          Buffer.byteLength(word, "utf-8"),
      ),
    );
  const counts = emptyLegislationCutCounts();
  const cuts = [];
  for (const text of ["§ 1", textOf(0.7), textOf(0.8), textOf(1.1)]) {
    const built = await loadCorpusProjectionRevisionBlock({
      runInTransaction: async () =>
        await Promise.resolve(panic("The given payload reads no rows")),
      material: MATERIAL,
      readTombstones: async () => panic("The fake payload reads no members"),
      nowMs: () => 0,
      recordBuildMs: () => undefined,
      payloadReader: async () =>
        await Promise.resolve(
          Result.ok({ text, ast: null, storedAst: { type: "absent" } }),
        ),
    });
    const { documentCount, legislationCut } = built.unwrap();
    cuts.push([documentCount > 1, legislationCut]);
    countLegislationCut(counts, {
      lease: MATERIAL.lease,
      cut: legislationCut,
    });
  }
  expect(cuts).toEqual([
    [false, null],
    [true, "stems"],
    [true, "stems"],
    [true, "text"],
  ]);
  expect(counts).toEqual({ text: 1, stems: 2 });
});
