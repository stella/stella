import { expect, test } from "bun:test";

import { CORPUS_PROJECTION_DERIVATION_REVISION } from "@/api/lib/legal-search/corpus-index-projection-materials";
import {
  corpusProjectionQuarantineMessage,
  parseCorpusProjectionQuarantineMessage,
} from "@/api/lib/legal-search/corpus-index-projection-quarantine";

test("a quarantine message reads back as written, whatever its detail", () => {
  const detail = "Corpus projection material lost provision keys: a:b\nnext";
  const message = corpusProjectionQuarantineMessage({
    reason: "derivation_panic",
    detail,
  });
  expect(message).toBe(
    `derivation_revision=${String(CORPUS_PROJECTION_DERIVATION_REVISION)} derivation_panic: ${detail}`,
  );
  expect(parseCorpusProjectionQuarantineMessage(message)).toEqual({
    derivationRevision: CORPUS_PROJECTION_DERIVATION_REVISION,
    reason: "derivation_panic",
    detail,
  });
});

test("a message in another form is not read as a quarantine", () => {
  for (const message of [
    "projection payload read failed before append",
    "derivation_revision=1 not_a_reason: detail",
    "derivation_revision=01 derivation_panic: detail",
    "derivation_revision=x derivation_panic: detail",
  ]) {
    expect(parseCorpusProjectionQuarantineMessage(message)).toBeNull();
  }
});

test("a derivation revision is a non-negative integer", () => {
  expect(() =>
    corpusProjectionQuarantineMessage({
      reason: "identifier_count_exceeded",
      detail: "detail",
      derivationRevision: -1,
    }),
  ).toThrow("Corpus projection derivation revision must be");
});
