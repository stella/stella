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
import { resolveExpandedCorpusQuery } from "@/api/lib/legal-search/expansion";
import { runWithPublicReadScope } from "@/api/lib/legal-search/public-read-timeout-context";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

// One process per file: no warm-up runs here, so the first search finds the
// Czech dictionary due and the refresh it starts is the only read.
const storage = startFakeS3();
afterAll(() => {
  storage.stop();
});

const search = () =>
  resolveExpandedCorpusQuery({
    build: (expand) => corpusFreeTextClause("nájemné", { expand }),
    jurisdiction: "CZE",
    mode: "on",
    text: "nájemné",
  });

test("a refresh a cancelled request made due still completes", async () => {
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
  const pointer = storage.holdNext({
    method: "GET",
    keyIncludes: morphologyDictionaryPointerKey("cs"),
  });

  const request = new AbortController();
  const answered = await runWithPublicReadScope(
    { budgetMs: 5000, signal: request.signal },
    async () => {
      const first = search();
      await pointer.reached;
      // The request ends while its refresh is still reading.
      request.abort(new DOMException("client went away", "AbortError"));
      return first;
    },
  );

  // The request's scope ended without waiting for the refresh it started.
  expect(pointer.isReached).toBe(true);
  expect(answered.isErr()).toBe(true);

  pointer.release();
  const expanded = await waitFor(
    () => {
      const resolved = search();
      return resolved.type === "query" &&
        resolved.dictionary.type === "dictionary"
        ? resolved
        : undefined;
    },
    { description: "the refresh lands the dictionary" },
  );
  expect(expanded).toMatchObject({
    dictionary: { contentHash, type: "dictionary" },
    expansion: { status: "as_configured" },
  });
});
