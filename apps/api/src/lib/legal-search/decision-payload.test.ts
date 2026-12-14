import { expect, test } from "bun:test";

import { SOURCE_ABSENT_TEXT } from "@stll/case-law-ingestion-core/decision-text";
import { EMPTY_AST } from "@stll/legal-ast/document-types";

import {
  decisionBodyState,
  payloadCarriesDocument,
} from "./corpus-content-hash";
import { caseLawCanonicalPayload } from "./decision-payload";

test("the canonical writer refuses publisher markers and error pages across sources", () => {
  for (const text of [
    ...SOURCE_ABSENT_TEXT.map((marker) => marker.text),
    "N/A",
    "N / A",
    "404 Not Found",
    "502 Bad Gateway",
    "<!DOCTYPE html><html><head><title>39 A 1/2026-35 - text</title></head><body>N/A</body></html>",
    "<html><title>503 Service Unavailable</title><body>Retry later</body></html>",
  ]) {
    expect(
      caseLawCanonicalPayload({
        fulltext: text,
        documentAst: EMPTY_AST,
      }).isErr(),
    ).toBe(true);
    expect(payloadCarriesDocument({ text, ast: null, sections: null })).toBe(
      false,
    );
  }
});

test("absence is distinct from a decision quoting a publisher marker", () => {
  for (const fulltext of [undefined, "", " \n\t "]) {
    const payload = caseLawCanonicalPayload({
      fulltext,
      documentAst: EMPTY_AST,
    }).unwrap();
    expect(decisionBodyState(payload)).toEqual({
      type: "absent",
      reason: "empty",
    });
    expect(payload.text).toBeNull();
  }
  const fulltext = "The words N/A and 404 Not Found were in the exhibit.";
  const payload = caseLawCanonicalPayload({
    fulltext,
    documentAst: EMPTY_AST,
  }).unwrap();
  expect(payload.text).toBe(fulltext);
  expect(payloadCarriesDocument(payload)).toBe(true);
});
