import { afterAll, expect, test } from "bun:test";

import {
  morphologyDictionaryKey,
  morphologyDictionaryPointerKey,
  NO_EXPANSION_DICTIONARY_IDENTITY,
  serializeExpansionDictionary,
} from "@stll/legal-morphology/dictionary";
import { createSha256 } from "@stll/sha256/bun";
import { waitFor } from "@stll/test-kit";

import { envBase } from "@/api/env-base";
import { zstdCompress } from "@/api/lib/compression";
import { corpusFreeTextClause } from "@/api/lib/legal-search/corpus-query";
import {
  expansionWarmupState,
  resolveExpandedCorpusQuery,
  startExpansionWarmup,
} from "@/api/lib/legal-search/expansion";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

// The process state under test (resident dictionaries, the warm-up) is the
// module's own, so this file holds the one process start it models.
const storage = startFakeS3();
afterAll(() => {
  storage.stop();
});

const bucket = envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET;

const seedCzechDictionary = (): string => {
  const payload = serializeExpansionDictionary([
    {
      documentFrequency: 4200,
      forms: ["nájemné", "nájemného", "nájemném"],
      stem: "nájemn",
    },
  ]);
  const hasher = createSha256();
  hasher.update(payload);
  const contentHash = hasher.digest("hex");
  storage.put(
    bucket,
    morphologyDictionaryKey("cs", contentHash),
    zstdCompress(payload),
  );
  storage.put(bucket, morphologyDictionaryPointerKey("cs"), contentHash);
  return contentHash;
};

const search = (jurisdiction: string) =>
  resolveExpandedCorpusQuery({
    build: (expand) => corpusFreeTextClause("nájemné", { expand }),
    jurisdiction,
    mode: "on",
    text: "nájemné",
  });

const pointerReads = () =>
  storage.requests.filter(
    ({ method, key }) =>
      method === "GET" && key === morphologyDictionaryPointerKey("cs"),
  ).length;

// The warm-up's state has no event of its own; it settles once both
// published languages' reads have.
const settled = async (): Promise<void> => {
  await waitFor(
    () => (expansionWarmupState() === "settled" ? true : undefined),
    { description: "the expansion warm-up settles" },
  );
};

test("searches before the startup read answer unexpanded at once, and none of them reads", async () => {
  const contentHash = seedCzechDictionary();
  const pointer = storage.holdNext({
    method: "GET",
    keyIncludes: morphologyDictionaryPointerKey("cs"),
  });

  expect(expansionWarmupState()).toBe("not_started");
  startExpansionWarmup("on");
  expect(expansionWarmupState()).toBe("warming");
  await pointer.reached;

  // The startup read is held at the store: every search answers without it.
  for (const answer of [search("CZE"), search("CZE"), search("CZE")]) {
    expect(answer).toEqual({
      dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
      expansion: { status: "unexpanded", reason: "dictionary_warming" },
      query: corpusFreeTextClause("nájemné") ?? "",
      type: "query",
    });
  }
  expect(pointerReads()).toBe(1);

  // A second start is the same process start, not a second read.
  startExpansionWarmup("on");
  expect(pointerReads()).toBe(1);

  pointer.release();
  await settled();

  const expanded = search("CZE");
  expect(expanded).toMatchObject({
    dictionary: { contentHash, type: "dictionary" },
    expansion: { status: "as_configured" },
    type: "query",
  });
  expect(expanded.type === "query" ? expanded.query : "").toContain(
    '"nájemného"',
  );
  expect(pointerReads()).toBe(1);

  // Polish has no published payload here, so its startup read settled with
  // nothing to serve, and its searches say so rather than that it is warming.
  expect(search("POL")).toMatchObject({
    expansion: { status: "unexpanded", reason: "no_dictionary" },
  });
});
