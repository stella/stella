import { expect, test } from "bun:test";

import { DECISION_IDENTIFIER_STORED_MAX_COUNT } from "@stll/legal-ast/decision-identifier";

import {
  CORPUS_PROJECTION_DERIVATION_REVISION,
  corpusProjectionQuarantineMessage,
  corpusProjectionQuarantinePrefix,
  CURRENT_CORPUS_PROJECTION_DERIVATION,
  parseCorpusProjectionQuarantineMessage,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";

test("a quarantine message reads back as written, whatever its detail", () => {
  const detail = "Corpus projection material lost provision keys: a:b\nnext";
  const message = corpusProjectionQuarantineMessage({
    reason: "derivation_panic",
    detail,
  });
  expect(message).toBe(
    `derivation_revision=${String(CORPUS_PROJECTION_DERIVATION_REVISION)} identifier_cap=${String(DECISION_IDENTIFIER_STORED_MAX_COUNT)} derivation_panic: ${detail}`,
  );
  expect(parseCorpusProjectionQuarantineMessage(message)).toEqual({
    derivationRevision: CORPUS_PROJECTION_DERIVATION_REVISION,
    identifierCap: DECISION_IDENTIFIER_STORED_MAX_COUNT,
    reason: "derivation_panic",
    detail,
  });
});

test("a message in another form is not read as a quarantine", () => {
  for (const message of [
    "projection payload read failed before append",
    "derivation_revision=1 derivation_panic: detail",
    "derivation_revision=1 identifier_cap=512 not_a_reason: detail",
    "derivation_revision=01 identifier_cap=512 derivation_panic: detail",
    "derivation_revision=1 identifier_cap=x derivation_panic: detail",
  ]) {
    expect(parseCorpusProjectionQuarantineMessage(message)).toBeNull();
  }
});

test("a message recorded under another revision or cap does not share the running prefix", () => {
  const running = corpusProjectionQuarantinePrefix(
    CURRENT_CORPUS_PROJECTION_DERIVATION,
  );
  for (const derivation of [
    {
      ...CURRENT_CORPUS_PROJECTION_DERIVATION,
      derivationRevision: CORPUS_PROJECTION_DERIVATION_REVISION + 1,
    },
    { ...CURRENT_CORPUS_PROJECTION_DERIVATION, identifierCap: 32 },
    // A cap whose digits begin the running one's is still another cap.
    {
      ...CURRENT_CORPUS_PROJECTION_DERIVATION,
      identifierCap: DECISION_IDENTIFIER_STORED_MAX_COUNT * 10,
    },
  ]) {
    const message = corpusProjectionQuarantineMessage({
      reason: "identifier_count_exceeded",
      detail: "detail",
      derivation,
    });
    expect(message.startsWith(running)).toBe(false);
    expect(parseCorpusProjectionQuarantineMessage(message)).toMatchObject(
      derivation,
    );
  }
});

test("a derivation revision and cap are non-negative integers", () => {
  expect(() =>
    corpusProjectionQuarantineMessage({
      reason: "identifier_count_exceeded",
      detail: "detail",
      derivation: {
        ...CURRENT_CORPUS_PROJECTION_DERIVATION,
        derivationRevision: -1,
      },
    }),
  ).toThrow("Corpus projection derivation revision must be");
  expect(() =>
    corpusProjectionQuarantineMessage({
      reason: "identifier_count_exceeded",
      detail: "detail",
      derivation: {
        ...CURRENT_CORPUS_PROJECTION_DERIVATION,
        identifierCap: 1.5,
      },
    }),
  ).toThrow("Corpus projection identifier cap must be");
});
