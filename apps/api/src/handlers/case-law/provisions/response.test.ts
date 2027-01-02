import { expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { statuteCitedBySchema } from "@stll/api-contract/statute-citation-tracking";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import { assertProperty } from "@stll/property-testing";

import type { listCitingDecisionsHandler } from "@/api/handlers/case-law/provisions/citing-decisions";
import type { listDecisionProvisionsHandler } from "@/api/handlers/case-law/provisions/list-for-decision";
import { toSafeId } from "@/api/lib/branded-types";
import { projectResponseText } from "@/api/lib/search/project-response-text";
import { responseByteBound } from "@/api/lib/search/response-byte-bound";

import { projectProvisionPreview } from "./response";
import {
  citationCountsSuccessResponseSchema,
  citingDecisionsSuccessResponseSchema,
  decisionProvisionsSuccessResponseSchema,
  PROVISION_PREVIEW_BLOCKS_MAX,
  PROVISION_PREVIEW_TEXT_BYTES,
} from "./response-schema";

const unicode = fc
  .array(fc.constantFrom("ě", "😀", "e\u0301", "\u0000", '"', "\\", "\ud800"), {
    minLength: 1,
    maxLength: 16,
  })
  .map((parts) => parts.join(""));

const provisionItem = (text: string) =>
  ({
    jurisdiction: text,
    workIdentifier: text,
    workNumber: 89,
    workYear: 2012,
    workCollection: text,
    workEli: text,
    workSource: "number",
    unit: "section",
    section: 1,
    sectionSuffix: text,
    subsection: text,
    letter: text,
    point: text,
    sentence: text,
    openEnded: false,
    anchor: text,
    versionValidFrom: text,
    versionBasis: { type: "inferred", kind: "decision_date" },
    inferredVersionCandidate: {
      type: "inferred",
      kind: "decision_date",
      versionValidFrom: text,
    },
    sentenceText: text,
    spanStart: 0,
    spanEnd: 10,
    confidence: 1,
    spanRole: "printed",
    printPieceId: text,
    printStart: 0,
    printEnd: 10,
    printText: text,
    namePieceId: text,
    nameStart: 0,
    nameEnd: 10,
    nameText: text,
    selection: "text",
    printedWorkIdentifier: text,
    targetDocumentId: null,
    targetStatus: "available",
  }) as const satisfies Extract<
    Awaited<ReturnType<typeof listDecisionProvisionsHandler>>,
    { items: unknown[] }
  >["items"][number];

const citingItem = (text: string) =>
  ({
    decisionId: toSafeId<"caseLawDecision">(
      "00000000-0000-4000-8000-000000000001",
    ),
    caseNumber: text,
    slug: text,
    court: text,
    courtAbbreviation: text,
    courtTier: "other",
    mentionCount: 1,
    snippetCitation: null,
    sourceUrl: text,
    country: text,
    language: text,
    decisionDate: text,
    versionValidFrom: text,
    versionBasis: { type: "inferred", kind: "decision_date" },
    inferredVersionCandidate: {
      type: "inferred",
      kind: "decision_date",
      versionValidFrom: text,
    },
    citationAuthority: 1,
    sentenceText: text,
    spanStart: 0,
    spanEnd: 10,
    languageAlternates: [],
  }) satisfies Extract<
    Awaited<ReturnType<typeof listCitingDecisionsHandler>>,
    { items: unknown[] }
  >["items"][number];

test("public decision provision previews bound serialized Unicode and disclose display truncation", async () => {
  await assertProperty(
    "public decision provision previews bound serialized Unicode and disclose display truncation",
    fc.property(unicode, (part) => {
      const text = part.repeat(16_385);
      const preview = projectProvisionPreview({
        key: "preview",
        documentId: toSafeId<"legislationDocument">(
          "00000000-0000-4000-8000-000000000001",
        ),
        language: text,
        anchorId: text,
        citedAnchorId: text,
        wordingOnDay: { status: "undated" },
        headings: [{ anchorId: text, level: 1, text }],
        heading: { id: text, anchorId: text, level: 1, text },
        blocks: Array.from(
          { length: PROVISION_PREVIEW_BLOCKS_MAX + 1 },
          () => ({ id: text, anchorId: text, text }),
        ),
        otherGaps: [],
      });
      const input = {
        items: [{ ...provisionItem(text), previewKey: "preview" }],
        limit: 1,
        nextCursor: null,
        status: { type: "current" },
        capability: { type: "supported", languages: ["cs"] },
        pendingSince: null,
        generation: "1",
        publishedProjectionDigest: null,
        previews: [preview],
      };
      const output = projectResponseText(
        input,
        decisionProvisionsSuccessResponseSchema,
      );
      expect(preview.truncated).toBe(true);
      expect(v.is(decisionProvisionsSuccessResponseSchema, output)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(
        responseByteBound(decisionProvisionsSuccessResponseSchema),
      );
      expect(input.items.at(0)?.sentenceText).toBe(text);
    }),
    { numRuns: 12 },
  );
});

test("a preview cut before its missing words still says that words are missing", () => {
  const before = "The rate is ";
  const long = "w".repeat(PROVISION_PREVIEW_TEXT_BYTES);
  const block = (id: string, text: string) => ({
    id,
    anchorId: id,
    text,
    gaps: [
      { kind: "formula" as const, at: text.indexOf(OBJECT_SIGN), anchorId: id },
    ],
  });
  const preview = projectProvisionPreview({
    key: "preview",
    documentId: toSafeId<"legislationDocument">(
      "00000000-0000-4000-8000-000000000001",
    ),
    language: "en",
    anchorId: "par_1",
    citedAnchorId: "par_1",
    wordingOnDay: { status: "undated" },
    headings: [],
    heading: null,
    blocks: [
      block("whole", `${before}${OBJECT_SIGN} of the fee.`),
      block("cut", `${long}${OBJECT_SIGN}`),
    ],
    otherGaps: [],
  });

  const [, cutText] = preview.blocks.map(({ text }) => text);
  expect(cutText).toBe(long);
  expect(preview.blocks.map(({ gaps }) => gaps)).toEqual([
    [{ kind: "formula", at: before.length }],
    [{ kind: "formula", at: long.length }],
  ]);
  expect(preview.truncated).toBe(true);
});

test("public provision citing decisions bound serialized Unicode and retain withheld excerpts", async () => {
  await assertProperty(
    "public provision citing decisions bound serialized Unicode and retain withheld excerpts",
    fc.property(unicode, (part) => {
      const text = part.repeat(16_385);
      const input = {
        items: [citingItem(text), { ...citingItem(text), sentenceText: null }],
        snapshot: null,
        tracking: "partly_tracked",
        nextCursor: null,
        limit: 2,
      };
      const output = projectResponseText(
        input,
        citingDecisionsSuccessResponseSchema,
      );
      expect(v.is(citingDecisionsSuccessResponseSchema, output)).toBe(true);
      expect(output.items.at(1)?.sentenceText).toBeNull();
      expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(
        responseByteBound(citingDecisionsSuccessResponseSchema),
      );
    }),
    { numRuns: 12 },
  );
});

test("public provision citation counts bound serialized Unicode anchors", async () => {
  await assertProperty(
    "public provision citation counts bound serialized Unicode anchors",
    fc.property(unicode, (part) => {
      const input = {
        status: "ready",
        tracking: "partly_tracked",
        provisions: [{ anchor: part.repeat(1025), decisionCount: 1 }],
      };
      const output = projectResponseText(
        input,
        citationCountsSuccessResponseSchema,
      );
      expect(v.is(citationCountsSuccessResponseSchema, output)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(
        responseByteBound(citationCountsSuccessResponseSchema),
      );
    }),
    { numRuns: 12 },
  );
});

test("provision reads require an explicit version basis", () => {
  const provision = { ...provisionItem("text"), previewKey: null };
  const decisionPage = {
    items: [provision],
    limit: 1,
    nextCursor: null,
    status: { type: "legacy" },
    capability: { type: "supported", languages: ["cs"] },
    pendingSince: null,
    generation: "0",
    publishedProjectionDigest: null,
    previews: [],
  };
  const citingPage = {
    items: [citingItem("text")],
    snapshot: null,
    tracking: "partly_tracked",
    limit: 1,
    nextCursor: null,
  };
  expect(v.is(decisionProvisionsSuccessResponseSchema, decisionPage)).toBe(
    true,
  );
  expect(v.is(citingDecisionsSuccessResponseSchema, citingPage)).toBe(true);
  for (const versionBasis of [
    undefined,
    { type: "stated" },
    { type: "inferred", kind: "unknown" },
  ]) {
    expect(
      v.is(decisionProvisionsSuccessResponseSchema, {
        ...decisionPage,
        items: [{ ...provision, versionBasis }],
      }),
    ).toBe(false);
    expect(
      v.is(citingDecisionsSuccessResponseSchema, {
        ...citingPage,
        items: [{ ...citingItem("text"), versionBasis }],
      }),
    ).toBe(false);
  }
});

test("statute citation responses reject a definitive tracking claim", () => {
  const page = { items: [], nextCursor: null, limit: 1, snapshot: null };
  const counts = { status: "ready", provisions: [] };
  const count = { status: "counted", count: 0 };
  for (const tracking of ["partly_tracked", "tracked"]) {
    const accepted = tracking === "partly_tracked";
    expect(
      v.is(citingDecisionsSuccessResponseSchema, { ...page, tracking }),
    ).toBe(accepted);
    expect(
      v.is(citationCountsSuccessResponseSchema, { ...counts, tracking }),
    ).toBe(accepted);
    expect(v.is(statuteCitedBySchema, { ...count, tracking })).toBe(accepted);
  }
});
