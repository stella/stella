import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import {
  DECISION_IDENTIFIER_MAX_LENGTH,
  DECISION_IDENTIFIER_TYPES,
  type DecisionIdentifier,
  type DecisionIdentifiers,
  hasDecisionIdentifierContent,
  persistedDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import { stripDangerousChars } from "@stll/legal-ast/text-sanitize";
import { assertProperty } from "@stll/property-testing";

import { absentDecisionTextFields, TEXT_ABSENCE_REASON } from "./decision-text";
import { EMPTY_AST, toPlainTextIngestionResult } from "./ingestion-types";
import { toPlainText } from "./plain-text";

const decision = (
  identifiers: DecisionIdentifiers,
  country: (typeof CASE_LAW_JURISDICTIONS)[number] = "USA",
) =>
  toPlainTextIngestionResult({
    caseNumber: "No. 1",
    court: "Court",
    country,
    language: "en",
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: "fixture",
    documentAst: EMPTY_AST,
    identifiers,
  });

/** What a decision read gives: a refusal's reason, or the identifiers it keeps. */
type Outcome =
  { refused: string } | { identifiers: { type: string; value: string }[] };

const caseNumber = (value: string): DecisionIdentifier => ({
  type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  value,
});
const reporter = (value: string): DecisionIdentifier => ({
  type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
  value,
});

describe("every identifier that crosses the plain-text boundary is one the store keeps", () => {
  test("a docket printed as markup alone is left out beside a reporter citation", () => {
    const read = decision([
      reporter("2025 NY Slip Op 51750(U)"),
      caseNumber("<br>"),
    ]).unwrap();
    expect(read.identifiers?.map(({ value }) => value.toString())).toEqual([
      "2025 NY Slip Op 51750(U)",
    ]);
  });

  test("a primary identifier with no text, or one too long to keep, refuses the decision typed", () => {
    const empty = decision([caseNumber("<p></p>"), reporter("1 U.S. 1")]);
    expect(empty.isErr() ? empty.error.reason : undefined).toBe(
      "empty-present-text",
    );
    const long = decision([
      reporter("1 U.S. 1"),
      caseNumber("9".repeat(DECISION_IDENTIFIER_MAX_LENGTH + 1)),
    ]);
    expect(long.isErr() ? long.error.reason : undefined).toBe(
      "unpersistable-identifier",
    );
    const dashes = decision([
      caseNumber("-".repeat(DECISION_IDENTIFIER_MAX_LENGTH + 1)),
    ]);
    expect(dashes.isErr() ? dashes.error.reason : undefined).toBe(
      "unpersistable-identifier",
    );
  });

  test("another field's refusal still names the decision", () => {
    const read = toPlainTextIngestionResult({
      caseNumber: "No. 1",
      court: "Court",
      country: "USA",
      language: "en",
      metadata: {},
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      rawHash: "fixture",
      documentAst: EMPTY_AST,
      decisionType: "https://publisher.example/types/1",
      identifiers: [caseNumber("<br>")],
    });
    expect(read.isErr() ? read.error.reason : undefined).toBe(
      "address-as-label",
    );
  });

  // Pieces a publisher prints in an identifier: text, the markup and
  // entities a reading removes, spaces and punctuation that alone name nothing.
  const piece = fc.constantFrom(
    "No.",
    "12-345",
    "U.S.",
    "a",
    "§",
    "<br>",
    "<br/>",
    "<p></p>",
    "<b>",
    "</b>",
    "<!-- x -->",
    "&nbsp;",
    "&amp;",
    "&#32;",
    " ",
    "\u00A0",
    "\u200B",
    ".",
    "-",
    "(",
    ")",
    "9".repeat(DECISION_IDENTIFIER_MAX_LENGTH),
  );
  const identifier: fc.Arbitrary<DecisionIdentifier> = fc
    .record({
      type: fc.constantFrom(...Object.values(DECISION_IDENTIFIER_TYPES)),
      value: fc.array(piece, { maxLength: 4 }).map((pieces) => pieces.join("")),
    })
    .map(({ type, value }) => ({ type, value }));

  test("a decision is refused typed or holds only identifiers the write keeps, and none that could be kept is lost", async () => {
    await assertProperty(
      "a decision is refused typed or holds only identifiers the write keeps, and none that could be kept is lost",
      fc.property(
        identifier,
        fc.array(identifier, { maxLength: 6 }),
        fc.constantFrom(...CASE_LAW_JURISDICTIONS),
        (first, rest, country) => {
          const reading = ({ type, value }: DecisionIdentifier) => ({
            type,
            value: toPlainText(value).unwrap().toString(),
          });
          const primary = reading(first);
          const others = rest.map(reading);
          const keeps = (candidate: DecisionIdentifier) =>
            persistedDecisionIdentifier(candidate) !== undefined;
          const unkeptWithText = others.find(
            (other) =>
              !keeps(other) && hasDecisionIdentifierContent(other.value),
          );
          let expected: Outcome;
          if (!keeps(primary)) {
            expected = {
              refused:
                stripDangerousChars(primary.value).trim() === ""
                  ? "empty-present-text"
                  : "unpersistable-identifier",
            };
          } else if (unkeptWithText === undefined) {
            expected = { identifiers: [primary, ...others.filter(keeps)] };
          } else {
            expected = { refused: "unpersistable-identifier" };
          }
          const read = decision([first, ...rest], country);
          const actual: Outcome = read.isErr()
            ? { refused: read.error.reason }
            : {
                identifiers: (read.value.identifiers ?? []).map(
                  ({ type, value }) => ({ type, value: value.toString() }),
                ),
              };
          expect(actual).toEqual(expected);
          if (read.isOk()) {
            for (const held of read.value.identifiers ?? []) {
              expect(persistedDecisionIdentifier(held)).toBeDefined();
            }
          }
        },
      ),
    );
  });
});
