import { afterAll, expect, test } from "bun:test";

import {
  morphologyDictionaryKey,
  morphologyDictionaryPointerKey,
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

// One process start per file: the warm-up and the resident dictionaries are
// the module's own state.
const storage = startFakeS3();
afterAll(() => {
  storage.stop();
});

const BOUND_MS = 200;

test("a parse that never finishes cannot hold the warm-up past its bound", async () => {
  const payload = serializeExpansionDictionary([
    { documentFrequency: 10, forms: ["nájemné", "nájemného"], stem: "nájemn" },
  ]);
  const hasher = createSha256();
  hasher.update(payload);
  const contentHash = hasher.digest("hex");
  const bucket = envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET;
  storage.put(
    bucket,
    morphologyDictionaryKey("cs", contentHash),
    zstdCompress(payload),
  );
  storage.put(bucket, morphologyDictionaryPointerKey("cs"), contentHash);
  const { promise: parseReached, resolve: reachParse } =
    Promise.withResolvers<undefined>();

  startExpansionWarmup("on", {
    boundMs: BOUND_MS,
    parse: async () => {
      reachParse(undefined);
      // The stalled parse: it never answers.
      return await Promise.withResolvers<never>().promise;
    },
  });
  await parseReached;
  await waitFor(
    () => (expansionWarmupState() === "settled" ? true : undefined),
    { description: "the warm-up settles at its bound" },
  );

  // The parse never answers, so a settled warm-up gave up at its bound.
  expect(
    resolveExpandedCorpusQuery({
      build: (expand) => corpusFreeTextClause("nájemné", { expand }),
      jurisdiction: "CZE",
      mode: "on",
      text: "nájemné",
    }),
  ).toMatchObject({
    expansion: { status: "unexpanded", reason: "no_dictionary" },
  });
});
