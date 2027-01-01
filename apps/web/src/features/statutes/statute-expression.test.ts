import { describe, expect, test } from "bun:test";

import {
  isEligibleLegislationExpression,
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";

import {
  ineligibleExpressionLabelKey,
  isComingVersion,
  isVersionInForce,
  readExpressionEligibility,
} from "@/features/statutes/statute-expression";
import messages from "@/i18n/langs/en.json";

const EVERY_EXPRESSION = LEGISLATION_EXPRESSION_KINDS.flatMap(
  (expressionKind) =>
    LEGISLATION_WINDOW_DISPOSITIONS.map((windowDisposition) => ({
      expressionKind,
      windowDisposition,
    })),
);

/** The English text a dotted message key names, or undefined. */
const messageAt = (key: string): unknown => {
  let node: unknown = messages;
  for (const segment of key.split(".")) {
    node =
      typeof node === "object" && node !== null
        ? Reflect.get(node, segment)
        : undefined;
  }
  return node;
};

test("only a version that can apply is named by the day it takes effect", () => {
  for (const expression of EVERY_EXPRESSION) {
    const from = (versionValidFrom: string) =>
      isComingVersion({
        ...expression,
        // What the API states for a window not open on the day.
        status: "historical",
        statusDay: "2026-09-10",
        versionValidFrom,
      });
    expect({ expression, coming: from("2999-01-01") }).toEqual({
      expression,
      coming: isEligibleLegislationExpression(expression),
    });
    expect(from("2004-01-22")).toBe(false);
  }
});

describe("the label a version that cannot apply carries", () => {
  test("every version the API never answers with is labelled, and no other", () => {
    for (const expression of EVERY_EXPRESSION) {
      const label = ineligibleExpressionLabelKey(expression);
      expect({ expression, labelled: label !== null }).toEqual({
        expression,
        labelled: !isEligibleLegislationExpression(expression),
      });
      if (label !== null) {
        expect(typeof messageAt(label)).toBe("string");
      }
    }
  });

  test("a promulgated text is named as one, whatever its window", () => {
    expect(
      ineligibleExpressionLabelKey({
        expressionKind: "promulgated",
        windowDisposition: "effective",
      }),
    ).toBe("statutes.expression.promulgated");
  });
});

describe("the version a list marks as in force", () => {
  test("is the default, with a current status, that can apply", () => {
    for (const expression of EVERY_EXPRESSION) {
      for (const status of LEGISLATION_DOCUMENT_STATUSES) {
        for (const isDefault of [true, false]) {
          const version = { ...expression, isDefault, status };
          expect({ version, marked: isVersionInForce(version) }).toEqual({
            version,
            marked:
              isDefault &&
              status === "current" &&
              isEligibleLegislationExpression(expression),
          });
        }
      }
    }
  });
});

describe("reading the eligibility fields off untyped data", () => {
  test("reads known values and refuses anything else", () => {
    expect(readExpressionEligibility("consolidation", "effective")).toEqual({
      expressionKind: "consolidation",
      windowDisposition: "effective",
    });
    expect(readExpressionEligibility(null, "effective")).toBeNull();
    expect(readExpressionEligibility("consolidation", "retired")).toBeNull();
  });
});
