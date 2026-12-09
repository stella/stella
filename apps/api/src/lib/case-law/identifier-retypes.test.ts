import { expect, test } from "bun:test";

import { plUokikDecisionIdentifiers } from "@stll/case-law-adapters/pl-uokik";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { czUohsDecisionIdentifiers } from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import {
  extractCitations,
  normalizeDecisionIdentifierValue,
} from "@/api/handlers/case-law/ingestion/citation-extractor";

import {
  IDENTIFIER_RETYPES,
  retypeLinkedTypes,
  retypeLinkedTypesHeldIn,
} from "./identifier-retypes";

test("each retype names a parser version its adapter has reached", () => {
  for (const { adapterKey, sinceParserVersion } of IDENTIFIER_RETYPES) {
    expect(PARSER_VERSIONS[adapterKey]).toBeGreaterThanOrEqual(
      sinceParserVersion,
    );
  }
});

test("a retype moves a value to a different type", () => {
  for (const { from, to } of IDENTIFIER_RETYPES) {
    expect(from).not.toBe(to);
  }
});

test("an arriving identifier links across only the retypes of its own jurisdiction", () => {
  const { CASE_NUMBER, AUTHORITY_REFERENCE_NUMBER } = DECISION_IDENTIFIER_TYPES;
  // A Polish docket may be an authority number stored before its retype.
  expect(retypeLinkedTypesHeldIn(CASE_NUMBER, "POL").toSorted()).toEqual(
    [AUTHORITY_REFERENCE_NUMBER, CASE_NUMBER].toSorted(),
  );
  // A docket held elsewhere is no row of a retyped source.
  expect(retypeLinkedTypesHeldIn(CASE_NUMBER, "CZE")).toEqual([CASE_NUMBER]);
  expect(retypeLinkedTypesHeldIn(CASE_NUMBER, "SVK")).toEqual([CASE_NUMBER]);
  // Every jurisdiction's list is a part of the unscoped one the SQL reads.
  for (const jurisdiction of ["POL", "CZE", "SVK", "HUN"] as const) {
    for (const type of Object.values(DECISION_IDENTIFIER_TYPES)) {
      expect(retypeLinkedTypes(type)).toEqual(
        expect.arrayContaining(retypeLinkedTypesHeldIn(type, jurisdiction)),
      );
    }
  }
});

const retypeOf = (adapterKey: string) => {
  const retype = IDENTIFIER_RETYPES.find(
    (entry) => entry.adapterKey === adapterKey,
  );
  if (retype === undefined) {
    throw new Error(`No retype for ${adapterKey}`);
  }
  return retype;
};

/** Every value the extractor reads from `texts`, normalized, by type. */
const extractedValues = (texts: readonly string[]) =>
  extractCitations(texts.map((text, index) => ({ index, text }))).map(
    ({ identifierType, citationText }) => ({
      type: identifierType,
      value: normalizeDecisionIdentifierValue(identifierType, citationText),
    }),
  );

test("the ÚOHS retype tells the values it moved from the ones it kept", () => {
  const { from, to, toValuePattern } = retypeOf(ADAPTER_KEYS.CZ_UOHS);
  const toValue = new RegExp(toValuePattern, "u");
  const extracted = extractedValues([
    "ÚOHS ÚOHS-S123/2024/VZ",
    "ÚOHS ÚOHS-R456/2025/VZ",
    "ÚOHS ÚOHS-12345/2024/500",
    "ÚOHS ÚOHS-54321/2025/500/ABC",
    "ÚOHS ÚOHS-S123/2024/VZ-12345/2024/500/JNe",
    "ÚOHS ÚOHS-R456/2025/VZ-54321/2025/310",
  ]);
  const emitted = czUohsDecisionIdentifiers({
    spisová_značka: "R0901/2026/VZ",
    číslo_jednací: "R0901/2026/VZ-90001/2026/163",
  }).map(({ type, value }) => ({
    type,
    value: normalizeDecisionIdentifierValue(type, value),
  }));
  const values = [...extracted, ...emitted];

  expect(values.map(({ type }) => type).toSorted()).toEqual([
    from,
    from,
    from,
    to,
    to,
    to,
    to,
    to,
  ]);
  for (const { type, value } of values) {
    expect({ value, isToValue: toValue.test(value) }).toEqual({
      value,
      isToValue: type === to,
    });
  }
});

test("the UOKiK retype reads every spelling of a decision number it moved", () => {
  const { from, to, toValuePattern } = retypeOf(ADAPTER_KEYS.PL_UOKIK);
  const toValue = new RegExp(toValuePattern, "u");
  const extracted = extractedValues([
    "decyzja Prezesa UOKiK nr DOK-1/2020",
    "decyzją Prezesa UOKiK nr RKR 51/2006",
    "Prezes UOKiK decyzją nr DIH-II-34/2026",
    "Prezes UOKiK decyzją nr DNR - 1 - 20/2026",
    "Prezes UOKiK decyzją nr RŁO-7/2025",
  ]);
  const emitted = ["DOK-9/2011", "DOZIK-5/2026"]
    .flatMap(plUokikDecisionIdentifiers)
    .map(({ type, value }) => ({
      type,
      value: normalizeDecisionIdentifierValue(type, value),
    }));
  const values = [...extracted, ...emitted];

  expect(values.map(({ type }) => type)).toEqual(values.map(() => to));
  for (const { value } of values) {
    expect({ value, isToValue: toValue.test(value) }).toEqual({
      value,
      isToValue: true,
    });
  }
  // A court's docket stored under `from` is not one the retype moved.
  for (const docket of ["II K 12/20", "XVII AmA 12/06", "I ACa 123/20"]) {
    const value = normalizeDecisionIdentifierValue(from, docket);
    expect({ value, isToValue: toValue.test(value) }).toEqual({
      value,
      isToValue: false,
    });
  }
});
