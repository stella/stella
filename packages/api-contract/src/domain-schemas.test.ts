import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  billingCodeInputSchema,
  boundedApiDateSchema,
  businessRegistryCredentialSchema,
  businessRegistryQuerySchema,
  clauseLanguageTagSchema,
  clauseTitleSchema,
  confirmationOtpSchema,
  contactSearchQuerySchema,
  counterpartyIdentifierSchema,
  documentTypeKeySchema,
  ianaTimeZoneIdSchema,
  knowledgeLongTextSchema,
  legislationDocumentTypeSchema,
  legislationLanguageCodeSchema,
  legislationStatusFilterSchema,
  matterBillingReferenceSchema,
  matterReferenceInputSchema,
  narrativeLanguageTagSchema,
  nonEmptyArraySchema,
  nonEmptyStringSchema,
  organizationRegisteredNameSchema,
  personNamePartSchema,
  positiveIntegerSchema,
  taskNameSchema,
  taskStatusFilterSchema,
  timeEntryInvoiceNarrativeSchema,
  timeEntryNarrativeInputSchema,
  workflowReasonInputSchema,
  workflowReasonSchema,
} from "./domain-schemas";

describe("domain-schemas", () => {
  test("boundedApiDateSchema enforces valid ISO calendar dates up to 10 chars", () => {
    expect(v.is(boundedApiDateSchema, "2026-04-15")).toBe(true);
    expect(v.is(boundedApiDateSchema, "2026-02-30")).toBe(false);
    expect(v.is(boundedApiDateSchema, "2026-04-15T00:00:00Z")).toBe(false);
    expect(v.is(boundedApiDateSchema, "")).toBe(false);
  });

  test("positiveIntegerSchema enforces integer >= 1 and optional upper bound", () => {
    const unbounded = positiveIntegerSchema();
    expect(v.is(unbounded, 1)).toBe(true);
    expect(v.is(unbounded, 500)).toBe(true);
    expect(v.is(unbounded, 0)).toBe(false);
    expect(v.is(unbounded, 1.5)).toBe(false);

    const capped = positiveIntegerSchema(50);
    expect(v.is(capped, 1)).toBe(true);
    expect(v.is(capped, 50)).toBe(true);
    expect(v.is(capped, 51)).toBe(false);
    expect(v.is(capped, 0)).toBe(false);
  });

  test("nonEmptyStringSchema and nonEmptyArraySchema reject empty inputs", () => {
    expect(v.is(nonEmptyStringSchema, "a")).toBe(true);
    expect(v.is(nonEmptyStringSchema, "")).toBe(false);

    const items = nonEmptyArraySchema(v.string());
    expect(v.is(items, ["one"])).toBe(true);
    expect(v.is(items, [])).toBe(false);
  });

  test("bounded string domain schemas enforce exact min/max boundaries", () => {
    const cases: readonly [string, v.GenericSchema, number, number][] = [
      ["matterReferenceInputSchema", matterReferenceInputSchema, 1, 64],
      ["matterBillingReferenceSchema", matterBillingReferenceSchema, 0, 128],
      ["confirmationOtpSchema", confirmationOtpSchema, 6, 6],
      ["contactSearchQuerySchema", contactSearchQuerySchema, 0, 512],
      [
        "businessRegistryCredentialSchema",
        businessRegistryCredentialSchema,
        1,
        512,
      ],
      ["businessRegistryQuerySchema", businessRegistryQuerySchema, 1, 256],
      ["counterpartyIdentifierSchema", counterpartyIdentifierSchema, 1, 32],
      ["personNamePartSchema", personNamePartSchema, 2, 100],
      [
        "organizationRegisteredNameSchema",
        organizationRegisteredNameSchema,
        1,
        512,
      ],
      ["taskStatusFilterSchema", taskStatusFilterSchema, 1, 32],
      ["taskNameSchema", taskNameSchema, 0, 255],
      ["workflowReasonInputSchema", workflowReasonInputSchema, 1, 1000],
      ["ianaTimeZoneIdSchema", ianaTimeZoneIdSchema, 1, 64],
      [
        "timeEntryNarrativeInputSchema",
        timeEntryNarrativeInputSchema,
        0,
        10_000,
      ],
      [
        "timeEntryInvoiceNarrativeSchema",
        timeEntryInvoiceNarrativeSchema,
        0,
        10_000,
      ],
      ["billingCodeInputSchema", billingCodeInputSchema, 0, 20],
      ["clauseTitleSchema", clauseTitleSchema, 1, 256],
      ["clauseLanguageTagSchema", clauseLanguageTagSchema, 1, 10],
      ["knowledgeLongTextSchema", knowledgeLongTextSchema, 0, 2000],
      ["documentTypeKeySchema", documentTypeKeySchema, 1, 128],
      ["legislationDocumentTypeSchema", legislationDocumentTypeSchema, 1, 128],
      ["legislationStatusFilterSchema", legislationStatusFilterSchema, 1, 32],
      ["legislationLanguageCodeSchema", legislationLanguageCodeSchema, 1, 8],
    ];

    for (const [, schema, min, max] of cases) {
      expect(v.is(schema, "a".repeat(min))).toBe(true);
      expect(v.is(schema, "a".repeat(max))).toBe(true);
      if (min > 0) {
        expect(v.is(schema, "a".repeat(min - 1))).toBe(false);
      }
      expect(v.is(schema, "a".repeat(max + 1))).toBe(false);
    }
  });

  test("workflowReasonSchema trims whitespace before checking bounds", () => {
    expect(v.parse(workflowReasonSchema, "  client requested  ")).toBe(
      "client requested",
    );
    expect(v.is(workflowReasonSchema, "   ")).toBe(false);
    expect(v.is(workflowReasonSchema, "a".repeat(1000))).toBe(true);
    expect(v.is(workflowReasonSchema, "a".repeat(1001))).toBe(false);
  });

  test("narrativeLanguageTagSchema enforces BCP-47 tag format and bounds", () => {
    expect(v.is(narrativeLanguageTagSchema, "cs")).toBe(true);
    expect(v.is(narrativeLanguageTagSchema, "en-US")).toBe(true);
    expect(v.is(narrativeLanguageTagSchema, "a")).toBe(false);
    expect(v.is(narrativeLanguageTagSchema, "en_US")).toBe(false);
    expect(v.is(narrativeLanguageTagSchema, `en-${"a".repeat(62)}`)).toBe(
      false,
    );
  });
});
