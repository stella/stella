import { panic } from "better-result";
import { expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { DECISION_BODY_TEXT_SOURCE } from "@stll/api-contract/case-law-body-source";
import { DECISION_FACT_METADATA_KEYS } from "@stll/api-contract/case-law-decision-facts";
import { DECISION_READ_RESOLUTION } from "@stll/api-contract/case-law-decision-resolution";
import type { ExtractionWarnings } from "@stll/api-contract/case-law-extraction-warnings";
import { DECISION_JUDGE_ROLES } from "@stll/api-contract/case-law-judges";
import type { PublisherMetadataConflict } from "@stll/api-contract/case-law-publisher-metadata-conflicts";
import {
  CITATION_TEXT_INCOMPLETE_REASONS,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import {
  indexedProvisionText,
  PROVISION_QUOTATION_STATUS,
  provisionCitationSchema,
  provisionCitationText,
} from "@stll/api-contract/provision-citation";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  courtListenerClusterReference,
  DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
  shownDecisionIdentifiers,
} from "@stll/legal-ast/decision-identifier";
import type { WireBlock } from "@stll/legal-ast/document-ast";
import {
  DOCUMENT_WINDOW_KIND,
  serializedBytes,
  serializedTextBytes,
  WHOLE_DOCUMENT_WINDOW,
} from "@stll/legal-ast/document-window";
import { SERVER_RENDER_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window-budget";
import { assertProperty } from "@stll/property-testing";

import { toSafeId } from "@/api/lib/branded-types";
import { DECISION_READ_STATUS } from "@/api/lib/case-law/decision-read-vocabulary";
import { DECISION_READER_PROSE_BYTES } from "@/api/lib/case-law/reader-text-fields";
import { READ_CASE_LAW_DECISION_PROJECTION } from "@/api/lib/chat/projections";
import { logger } from "@/api/lib/observability/logger";
import * as observation from "@/api/lib/observability/observe-failure";

import { withProvisionQuotations } from "./provision-quotations";
import {
  DECISION_READER_NON_DOCUMENT_MAX_BYTES,
  projectDecisionReader,
  readDecisionSuccessResponseSchema,
} from "./read-response";

/** Where and why a reader answer breaks its declared schema; empty when it holds. */
const schemaIssues = (response: unknown) => {
  const parsed = v.safeParse(readDecisionSuccessResponseSchema, response);
  return parsed.success
    ? []
    : parsed.issues.map((issue) => ({
        path: v.getDotPath(issue),
        message: issue.message,
      }));
};

const UUID = "00000000-0000-4000-8000-000000000001";
const decisionId = toSafeId<"caseLawDecision">(UUID);
const sourceId = toSafeId<"caseLawSource">(UUID);
const citationId = toSafeId<"caseLawCitation">(UUID);

const decisionWithText = (text: string) => {
  const textField = { type: TEXT_FIELD_TYPE.PRESENT, text } as const;
  return {
    extractionWarnings: [],
    textIncompleteReason: null,
    textWithheldReason: null,
    documentPending: false,
    hasDocument: true,
    documentReadFailed: false,
    documentUnavailable: false,
    id: decisionId,
    resolution: {
      type: DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT,
      absorbedDecisionId: decisionId,
      anchorPrefix: text,
    },
    caseNumber: text,
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    slug: text,
    ecli: text,
    identifiers: [{ type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: text }],
    identifiersOmitted: 0,
    court: text,
    courtId: text,
    courtAbbreviation: text,
    courtTier: "other",
    country: text,
    language: text,
    languageGroupKey: text,
    decisionDate: text,
    decisionType: text,
    citationCount: 17,
    appealReviews: {
      status: "none_found" as const,
      basis: "available_corpus" as const,
      reason: "no_link_in_corpus" as const,
      reviewedBy: [],
      reviews: [],
      reviewedByTruncated: false,
      reviewsTruncated: false,
    },
    documentAst: {
      version: 1,
      source: {
        system: "test",
        documentId: "decision",
        webUrl: "",
        printUrl: "",
      },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [
        {
          id: "p-1",
          anchorId: "p-1",
          type: "paragraph",
          inlines: [{ type: "text", text }],
          plainText: text,
        },
      ],
    },
    fulltext: text,
    projectionDigest: text,
    documentAstSource: "row",
    sections: [{ index: 0, type: "header", title: text, blockIndices: [0] }],
    bodySource: { textSource: DECISION_BODY_TEXT_SOURCE.HOST },
    sourceUrl: text,
    sourceAttributionUrl: text,
    sourceLanguages: Array.from({ length: 256 }, () => text),
    documentUrl: text,
    metadata: {
      title: text,
      nested: { values: [text, { [text]: text }] },
      deeper: { a: { b: { c: { d: { text } } } } },
      many: Array.from({ length: 256 }, () => text),
    },
    headnote: textField,
    textFields: {
      abstract: textField,
      headnote: textField,
      legalSentence: textField,
      summary: textField,
    },
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    source: {
      id: sourceId,
      name: text,
      adapterKey: text,
    },
    aiUse: { text: false, publisherFields: false },
    judges: [
      {
        role: DECISION_JUDGE_ROLES[0],
        name: text,
        judgeId: null,
        portrait: { url: text, attribution: text },
      },
    ],
    citationsFrom: [
      {
        id: citationId,
        citationText: text,
        citedDecisionId: decisionId,
        sectionIndex: null,
      },
    ],
    citationsTo: [
      {
        id: citationId,
        citationText: text,
        citingDecisionId: decisionId,
        sectionIndex: null,
      },
    ],
    citationsNextCursor: null,
    caseFile: { items: [], nextCursor: null, limit: 50 },
    languageAlternates: [
      {
        id: text,
        caseNumber: text,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: text,
        court: text,
        decisionDate: text,
        language: text,
        slug: text,
        hasDocument: true,
      },
    ],
  } satisfies Parameters<typeof projectDecisionReader>[0];
};

test("a decision reader preserves each language version's reference type", () => {
  const decision = decisionWithText("12-345");
  const alternate =
    decision.languageAlternates.at(0) ?? panic("fixture has an alternate");
  const references = [
    {
      language: "fr",
      caseNumber: courtListenerClusterReference("383875"),
      caseNumberType: DECISION_IDENTIFIER_TYPES.SOURCE_RECORD,
    },
    {
      language: "de",
      caseNumber: "12-345",
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    },
  ];
  const languageAlternates = references.map((reference) => ({
    ...alternate,
    ...reference,
  }));
  const response = v.parse(
    readDecisionSuccessResponseSchema,
    projectDecisionReader({ ...decision, languageAlternates }),
  );
  expect(response.languageAlternates).toMatchObject(references);
});

test("decision readers bound every non-document Unicode field and retain official text", async () => {
  await assertProperty(
    "decision readers bound every non-document Unicode field and retain official text",
    fc.property(
      fc.array(
        fc.constantFrom(
          "😀",
          "ř",
          "e\u0301",
          "\u0000",
          '"',
          "\\",
          "\ud800",
          "&",
        ),
        { minLength: 1, maxLength: 8 },
      ),
      (characters) => {
        const text = characters.join("").repeat(80_000);
        const original = decisionWithText(text);
        const response = projectDecisionReader(original);
        expect(schemaIssues(response)).toEqual([]);
        expect(response.fulltext).toBe(text);
        expect(response.documentAst).toBe(original.documentAst);
        const { documentAst, fulltext, sections, ...nonDocument } = response;
        expect(documentAst).toBe(original.documentAst);
        expect(fulltext).toBe(text);
        const coordinates = (
          list: readonly { index: number; blockIndices: number[] }[] | null,
        ) => list?.map((section) => [section.index, section.blockIndices]);
        expect(coordinates(sections)).toEqual(coordinates(original.sections));
        expect(
          Buffer.byteLength(JSON.stringify(nonDocument)),
        ).toBeLessThanOrEqual(DECISION_READER_NON_DOCUMENT_MAX_BYTES);
      },
    ),
    { numRuns: 12 },
  );
});

test("BOE relationships survive exhausted metadata budgets with whole entries and exact omissions", () => {
  const decision = decisionWithText("Texto");
  const source = { ...decision.source, adapterKey: ADAPTER_KEYS.ES_TC_BOE };
  const ids = Array.from({ length: 70 }, (_, i) => `BOE-A-2024-${i + 1}`);
  const vote = {
    role: "unknown" as const,
    byline: "Voto particular de doña Alba Loma.",
    authors: { type: "corroborated" as const, names: ["Alba Loma"] },
    headingBlockId: "b2",
    bodyBlockIds: Array.from({ length: 178 }, (_, i) => `b${i + 3}`),
  };
  const oversized = {
    ...vote,
    authors: {
      type: "corroborated",
      names: Array.from({ length: 17 }, () => "Alba Loma"),
    },
  };
  const span = { start: 0, end: 5 };
  const mentions = [
    { ...span, type: "act" },
    { ...span, type: "gap:unverified", spanKind: "clause", work: null },
    { ...span, type: "range", from: "14", to: "16", work: "CE" },
    ...Array.from({ length: 67 }, () => ({
      ...span,
      type: "article" as const,
      article: "24.2",
      qualifier: "párrafo segundo",
      work: "CE",
    })),
  ] as const;
  const metadata = {
    padding: ids,
    provisionMentions: mentions,
    votes: [oversized, ...Array.from({ length: 9 }, () => vote)],
    correctsBoeIds: ids,
    correctedByBoeIds: ids.slice(0, 1),
    referencedBoeIds: ids,
  };
  for (const window of [
    DOCUMENT_WINDOW_KIND.whole,
    DOCUMENT_WINDOW_KIND.head,
  ]) {
    const read = projectDecisionReader(
      { ...decision, source, metadata },
      window,
    );
    expect(schemaIssues(read)).toEqual([]);
    expect(read.metadata).toEqual({ padding: ids.slice(0, 31) });
    expect(read.metadataOmitted).toBe(ids.length - 31);
    expect(read.boeRelationships).toEqual({
      provisionMentions: { items: mentions.slice(0, 64), omitted: 6 },
      votes: { items: Array.from({ length: 7 }, () => vote), omitted: 3 },
      correctsBoeIds: { items: ids.slice(0, 64), omitted: 6 },
      correctedByBoeIds: { items: ids.slice(0, 1), omitted: 0 },
      referencedBoeIds: { items: ids.slice(0, 64), omitted: 6 },
    });
  }
  const invalid = projectDecisionReader({
    ...decision,
    source,
    metadata: {
      votes: "unreadable",
      provisionMentions: [
        { ...span, type: "article", article: "24", work: "x".repeat(513) },
        ...mentions.slice(0, 1),
      ],
    },
  });
  expect(invalid.boeRelationships?.provisionMentions).toEqual({
    items: mentions.slice(0, 1),
    omitted: 1,
  });
  expect(invalid.boeRelationships?.votes).toEqual({ items: [], omitted: null });
  const other = projectDecisionReader({
    ...decision,
    metadata: { votes: ["other"] },
  });
  expect(other).not.toHaveProperty("boeRelationships");
  expect(other.metadata).toEqual({ votes: ["other"] });
});

test("decision readers serve the publisher's language list whole, past the metadata budget", () => {
  const languages = ["bg", "cs", "da", "de", "en", "fr", "ga", "ro"];
  const response = projectDecisionReader({
    ...decisionWithText("text"),
    // A multilingual record states more keys than the metadata projection
    // keeps; the language list must not depend on where it sorts among them.
    metadata: Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [`key${index}`, "value"]),
    ),
    sourceLanguages: languages,
  });

  expect(Object.keys(response.metadata).length).toBeLessThan(64);
  expect(response.sourceLanguages).toEqual(languages);
  expect(schemaIssues(response)).toEqual([]);
});

test("decision readers keep typed publisher conflicts past the metadata budget", () => {
  const conflicts = [
    {
      kind: "issuing-court-conflict",
      field: "court",
      evidence: [
        { surface: "listing", value: "Krajský soud v Plzni" },
        { surface: "body-opening", value: "Krajský soud v Brně" },
      ],
      openingDate: {
        kind: "sitting",
        surface: "body-opening",
        value: "2024-02-29",
      },
    },
  ] satisfies PublisherMetadataConflict[];
  const response = projectDecisionReader({
    ...decisionWithText("Odůvodnění rozsudku"),
    court: "Krajský soud v Plzni",
    decisionDate: "2024-04-04",
    metadata: Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [`key${index}`, "hodnota"]),
    ),
    publisherMetadataConflicts: conflicts,
  });

  expect(Object.keys(response.metadata).length).toBeLessThan(64);
  expect(response.court).toBe("Krajský soud v Plzni");
  expect(response.decisionDate).toBe("2024-04-04");
  expect(response.publisherMetadataConflicts).toEqual(conflicts);
  expect(schemaIssues(response)).toEqual([]);
});

test("decision readers preserve section block references so citation section indices resolve", () => {
  const sections = Array.from({ length: 300 }, (_, index) => ({
    index,
    type: "argumentation" as const,
    title: null,
    blockIndices: [index],
  }));
  const response = projectDecisionReader({
    ...decisionWithText("text"),
    sections,
  });

  expect(response.sections).toEqual(sections);
  expect(schemaIssues(response)).toEqual([]);
});

test("decision API projection preserves typed extraction warnings", () => {
  const extractionWarnings = [
    { rule: "html-tag", count: 7, firstOffsets: [0, 8, 16] },
  ] satisfies ExtractionWarnings;
  const decision = projectDecisionReader({
    ...decisionWithText("Court text"),
    extractionWarnings,
  });
  expect(decision.extractionWarnings).toEqual(extractionWarnings);
  expect(v.is(readDecisionSuccessResponseSchema, decision)).toBe(true);
  for (const warning of [
    { rule: "html-tag", count: "7", firstOffsets: [0] },
    { rule: "html-tag", count: 7, firstOffsets: ["0"] },
  ]) {
    expect(
      v.is(readDecisionSuccessResponseSchema, {
        ...decision,
        extractionWarnings: [warning],
      }),
    ).toBe(false);
  }
});
test.each([
  { indices: [0, 1, 300], valid: true },
  { indices: ["0"], valid: false },
  { indices: [-1], valid: false },
  { indices: [1.5], valid: false },
  { indices: [null], valid: false },
  { indices: [true], valid: false },
])(
  "decision section block references validate $indices",
  ({ indices, valid }) => {
    const response = projectDecisionReader(decisionWithText("text"));
    expect(
      v.safeParse(readDecisionSuccessResponseSchema, {
        ...response,
        sections: [
          { index: 0, type: "header", title: null, blockIndices: indices },
        ],
      }).success,
    ).toBe(valid);
  },
);

test.each(CITATION_TEXT_INCOMPLETE_REASONS)(
  "decision reader completion accepts %s according to its contract",
  (reason) => {
    expect(
      v.is(
        readDecisionSuccessResponseSchema.entries.textIncompleteReason,
        reason,
      ),
    ).toBe(reason !== "absent_ast");
  },
);

test("a decision reader names the retired copy its address reached it by", () => {
  const resolution = {
    type: DECISION_READ_RESOLUTION.RETIRED_COPY,
    retiredDecisionId: decisionId,
  };
  const response = projectDecisionReader({
    ...decisionWithText("text"),
    resolution,
  });
  expect(response.resolution).toEqual(resolution);
  expect(schemaIssues(response)).toEqual([]);
});

test("a decision reader leaves omission fields out of ordinary reads", () => {
  const ordinary = projectDecisionReader(decisionWithText("text"));
  const projected = projectDecisionReader({
    ...decisionWithText("text"),
    identifiersOmitted: 0,
  });

  expect(ordinary).toEqual(projected);
  expect(projected).not.toHaveProperty("identifiersOmitted");
  expect(projected).not.toHaveProperty("identifiersOmittedByType");
  expect(schemaIssues(projected)).toEqual([]);
});

test("a decision reader lists the shown identifiers and counts the rest", () => {
  const caseNumber = (index: number) => ({
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value: `12-${String(100 + index)}`,
  });
  const stored = [
    caseNumber(0),
    ...Array.from({ length: 355 }, (_, index) => caseNumber(index + 1)),
  ] as const;
  const primary = {
    caseNumber: caseNumber(0).value,
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  };
  const response = projectDecisionReader({
    ...decisionWithText("text"),
    ...primary,
    ...shownDecisionIdentifiers(stored, primary),
  });

  expect(response.identifiers).toEqual(
    stored.slice(0, DECISION_IDENTIFIER_SHOWN_MAX_COUNT),
  );
  expect(response.identifiersOmitted).toBe(
    356 - DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  );
  expect(response.identifiersOmittedByType).toEqual({
    [DECISION_IDENTIFIER_TYPES.CASE_NUMBER]:
      356 - DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  });
  expect(schemaIssues(response)).toEqual([]);
  expect(
    schemaIssues({ ...response, identifiers: stored.slice(0, 33) }),
  ).toEqual([expect.objectContaining({ path: "identifiers" })]);
});

// A decision read for a page rendered on a server carries the decision's
// head: whatever the decision's length, its document stays within the
// window's budget, and a decision within the budget reads as a whole read.

/** A decision block as the wire carries it: multi-byte prose, a heading now and then. */
const wireBlock = (index: number, words: number): WireBlock =>
  index % 9 === 0
    ? {
        id: `h-${index}`,
        anchorId: `h-${index}`,
        type: "heading",
        level: 2,
        inlines: [{ type: "text", text: `Část ${index}` }],
      }
    : {
        id: `p-${index}`,
        anchorId: `p-${index}`,
        type: "paragraph",
        inlines: [
          {
            type: "text",
            text: "Soud rozhodl o žalobě ve věci ochrany osobnosti. ".repeat(
              words,
            ),
          },
        ],
      };

const decisionWithBlocks = (blocks: WireBlock[]) => {
  const base = decisionWithText("x");
  return {
    ...base,
    documentAst: { ...base.documentAst, blocks },
    fulltext: null,
    sections: null,
  } satisfies Parameters<typeof projectDecisionReader>[0];
};

const blocksOf = (documentAst: unknown): unknown[] =>
  v.parse(v.object({ blocks: v.array(v.unknown()) }), documentAst).blocks;

const totalBytes = (items: readonly unknown[]) =>
  items.reduce<number>((total, item) => total + serializedBytes(item), 0);

test("a head read bounds the decision's blocks and keeps a short one whole", async () => {
  await assertProperty(
    "a head read bounds the decision's blocks and keeps a short one whole",
    fc.property(
      fc.array(fc.integer({ min: 1, max: 300 }), {
        minLength: 1,
        maxLength: 120,
      }),
      (sizes) => {
        const decision = decisionWithBlocks(
          sizes.map((words, index) => wireBlock(index, words)),
        );
        const whole = projectDecisionReader(decision);
        const head = projectDecisionReader(decision, DOCUMENT_WINDOW_KIND.head);
        expect(schemaIssues(head)).toEqual([]);
        expect(whole.documentWindow).toEqual(WHOLE_DOCUMENT_WINDOW);
        const wholeBlocks = blocksOf(whole.documentAst);
        if (
          totalBytes(wholeBlocks) <= SERVER_RENDER_DOCUMENT_WINDOW.headBytes
        ) {
          // Within the budget, the head read is the whole read.
          expect(head).toEqual(whole);
          return;
        }
        const window =
          head.documentWindow.kind === DOCUMENT_WINDOW_KIND.head
            ? head.documentWindow
            : panic("A decision past the budget read whole");
        expect(window.blockCount).toBe(sizes.length);
        const blocks = blocksOf(head.documentAst);
        const opening = blocks.slice(0, window.headBlockCount);
        // The opening is the decision's own first blocks, in order, and what
        // follows it is headings alone.
        expect(opening).toEqual(wholeBlocks.slice(0, window.headBlockCount));
        expect(totalBytes(opening)).toBeLessThanOrEqual(
          SERVER_RENDER_DOCUMENT_WINDOW.headBytes,
        );
        const later = blocks.slice(window.headBlockCount);
        expect(totalBytes(later)).toBeLessThanOrEqual(
          SERVER_RENDER_DOCUMENT_WINDOW.outlineBytes,
        );
        expect(
          later.every((block) =>
            v.is(v.object({ type: v.literal("heading") }), block),
          ),
        ).toBe(true);
      },
    ),
  );
});

test("a head read of a decision megabytes long stays within the window", () => {
  // Several times the longest judgments the corpus holds.
  const decision = decisionWithBlocks(
    Array.from({ length: 4000 }, (_, index) => wireBlock(index, 12)),
  );
  const whole = projectDecisionReader(decision);
  const head = projectDecisionReader(decision, DOCUMENT_WINDOW_KIND.head);
  const windowBytes =
    SERVER_RENDER_DOCUMENT_WINDOW.headBytes +
    SERVER_RENDER_DOCUMENT_WINDOW.outlineBytes;
  // Everything the AST carries beside its blocks, and the read's other fields.
  const envelopeBytes =
    serializedBytes({ ...decision.documentAst, blocks: [] }) +
    DECISION_READER_NON_DOCUMENT_MAX_BYTES;
  expect(serializedBytes(whole)).toBeGreaterThan(4 * windowBytes);
  expect(head.documentWindow.kind).toBe(DOCUMENT_WINDOW_KIND.head);
  // What the read costs on the wire, all of it.
  expect(serializedBytes(head)).toBeLessThanOrEqual(
    windowBytes + envelopeBytes,
  );
});

test.each([
  ["no AST", null],
  ["an AST without blocks", decisionWithBlocks([]).documentAst],
] as const)(
  "a head read bounds a decision that carries text and %s",
  (_name, documentAst) => {
    const decision = {
      ...decisionWithBlocks([]),
      documentAst,
      fulltext: "Odůvodnění rozsudku.\n".repeat(60_000),
    };
    const head = projectDecisionReader(decision, DOCUMENT_WINDOW_KIND.head);
    expect(schemaIssues(head)).toEqual([]);
    // The AST, absent or empty, is carried as it is.
    expect(head.documentAst).toEqual(documentAst);
    expect(head.documentWindow).toMatchObject({
      kind: DOCUMENT_WINDOW_KIND.head,
      fulltextLength: decision.fulltext.length,
    });
    expect(serializedTextBytes(head.fulltext ?? "")).toBeLessThanOrEqual(
      SERVER_RENDER_DOCUMENT_WINDOW.headBytes,
    );
    expect(head.fulltext).not.toBe("");
    expect(decision.fulltext.startsWith(head.fulltext ?? "-")).toBe(true);
  },
);

test("metadata projection preserves source credits and publisherBlocked even when earlier keys exceed the node cap", () => {
  const oversizedMetadata: Record<string, unknown> = {};
  for (let index = 0; index < 40; index += 1) {
    oversizedMetadata[`extra_${index}`] = { nested: index };
  }
  const credit = {
    publisher: "Archiv",
    licence: "CC-BY-4.0",
    adaptation: { type: "adapted" },
  } as const;
  oversizedMetadata["publisherBlocked"] = {
    blocked: true,
    dateBlocked: "2020-01-01",
  };
  const decision = {
    ...decisionWithText("text"),
    sourceAttribution: credit,
    metadata: oversizedMetadata,
  };
  const projected = projectDecisionReader(decision);
  expect(schemaIssues(projected)).toEqual([]);
  expect(projected.sourceAttribution).toEqual(credit);
  expect(projected.metadata["publisherBlocked"]).toEqual({
    blocked: true,
    dateBlocked: "2020-01-01",
  });
});

test("metadata projection keeps every fact the reader prints when earlier keys exceed the node cap", () => {
  const facts = Object.fromEntries(
    DECISION_FACT_METADATA_KEYS.map((key) => [key, `stated ${key}`]),
  );
  const projected = projectDecisionReader({
    ...decisionWithText("text"),
    metadata: {
      ...Object.fromEntries(
        Array.from({ length: 40 }, (_, index) => [`extra_${index}`, index]),
      ),
      ...facts,
    },
  });
  expect(schemaIssues(projected)).toEqual([]);
  expect(projected.metadata).toMatchObject(facts);
  expect(projected.metadataOmitted).toBeGreaterThan(0);
});

test("metadata projection counts skipped branches once and captures one cut per read", () => {
  const info = spyOn(logger, "info").mockImplementation(() => undefined);
  const observed = spyOn(observation, "observeFailure").mockImplementation(
    () => undefined,
  );
  try {
    const read = decisionWithText("text");
    const values = Array.from({ length: 31 }, (_, index) => index);
    const whole = projectDecisionReader({ ...read, metadata: { values } });
    expect(whole.metadata).toEqual({ values });
    expect(whole).not.toHaveProperty("metadataOmitted");
    expect(observed).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    const cut = projectDecisionReader({
      ...read,
      metadata: { values: [...values, 31, 32], extra: { nested: true } },
    });
    expect(cut.metadata).toEqual({ values });
    expect(cut).toHaveProperty("metadataOmitted", 3);
    expect(observed).not.toHaveBeenCalled();
    expect(info.mock.calls).toEqual([
      [
        "case_law.decision_metadata_bounded",
        {
          country: read.country,
          skippedNodes: 3,
          nodeLimit: 32,
        },
      ],
    ]);
    const controlled = projectDecisionReader({
      ...read,
      metadata: { extra: true, publisherBlocked: { values } },
    });
    expect(controlled.metadataOmitted).toBe(2);
    expect(info).toHaveBeenCalledTimes(1);
    expect(observed).toHaveBeenCalledTimes(1);
    expect(observed.mock.calls.at(0)?.[1].sink.event).toBe(
      "case_law.decision_metadata_omitted",
    );
  } finally {
    info.mockRestore();
    observed.mockRestore();
  }
});

test("key conflicts and depth or text cuts stay visible alongside a full node budget", () => {
  const info = spyOn(logger, "info").mockImplementation(() => undefined);
  const observed = spyOn(observation, "observeFailure").mockImplementation(
    () => undefined,
  );
  try {
    const read = decisionWithText("text");
    const key = "k".repeat(512);
    for (const fields of [
      { [key]: "first", [`${key}x`]: "second" },
      { a: { b: { c: { d: { e: { f: 1 } } } } } },
      { a: "a".repeat(65_537) },
    ]) {
      observed.mockClear();
      const cut = projectDecisionReader({
        ...read,
        metadata: { ...fields, values: Array.from({ length: 40 }, () => 1) },
      });
      expect(cut.metadataOmitted).toBeGreaterThan(1);
      expect(observed).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();
    }
  } finally {
    info.mockRestore();
    observed.mockRestore();
  }
});

test("exact metadata keys win in either order and each clipped or skipped branch counts once", () => {
  const read = decisionWithText("text");
  const key = "k".repeat(512);
  const clipped = `${key}x`;
  const text = "a".repeat(65_536);
  for (const metadata of [
    { [clipped]: "A", [key]: "B" },
    { [key]: "B", [clipped]: "A" },
  ]) {
    const response = projectDecisionReader({ ...read, metadata });
    expect(response.metadata).toEqual({ [key]: "B" });
    expect(response.metadataOmitted).toBe(1);
  }
  const response = projectDecisionReader({
    ...read,
    metadata: {
      [clipped]: `${text}x`,
      a: { b: { c: { d: { e: { f: 1, g: 2 } } } } },
      metadataOmitted: 99,
    },
  });
  expect(response.metadata).toEqual({
    [key]: text,
    a: { b: { c: { d: { e: null } } } },
    metadataOmitted: 99,
  });
  expect(response.metadataOmitted).toBe(3);
});

test("decision metadata survives the wire whole or reports a positive omission count", async () => {
  const info = spyOn(logger, "info").mockImplementation(() => undefined);
  const observed = spyOn(observation, "observeFailure").mockImplementation(
    () => undefined,
  );
  try {
    const read = decisionWithText("text");
    const key = fc.oneof(
      fc.string(),
      fc.constantFrom(
        "publisherBlocked",
        "constructor",
        "__proto__",
        "prototype",
        "Ω".repeat(257),
      ),
    );
    const value = fc.oneof(
      fc.jsonValue(),
      fc.constant("🌍".repeat(16_385)),
      fc.array(fc.integer(), { maxLength: 45 }),
      fc.constant({ a: { b: { c: { d: { e: 1 } } } } }),
    );
    await assertProperty(
      "decision metadata survives the wire whole or reports a positive omission count",
      fc.property(
        fc.oneof(
          fc.dictionary(key, value),
          fc
            .array(fc.integer(), { minLength: 30, maxLength: 48 })
            .map((items) =>
              Object.fromEntries(
                items.map((item, index) => [String(index), item]),
              ),
            ),
        ),
        (metadata) => {
          observed.mockClear();
          info.mockClear();
          const response = v.parse(
            readDecisionSuccessResponseSchema,
            projectDecisionReader({ ...read, metadata }),
          );
          expect(response.metadataOmitted === undefined).toBe(
            Bun.deepEquals(response.metadata, metadata),
          );
          if (response.metadataOmitted === undefined) {
            expect(response.metadata).toEqual(metadata);
            expect(observed).not.toHaveBeenCalled();
            expect(info).not.toHaveBeenCalled();
          } else {
            expect(response.metadataOmitted).toBeGreaterThan(0);
            expect(observed.mock.calls.length + info.mock.calls.length).toBe(1);
          }
        },
      ),
    );
  } finally {
    info.mockRestore();
    observed.mockRestore();
  }
});

test("the reader derives overlapping quotations before the document and metadata windows", async () => {
  const prefix = "😀".repeat(SERVER_RENDER_DOCUMENT_WINDOW.headBytes);
  const passage = "Art. 1 e art. 2 della Reg. auton. Sardegna";
  const fulltext = prefix + passage;
  const note = "😀 art. 7";
  const metadata = await withProvisionQuotations({
    metadata: {
      italianArchive: { massimaCitationCount: 1 },
      noisy: Array.from({ length: 50 }, (_, index) => index),
      archive: {
        decision: {
          provisionCitations: [
            {
              type: "unverified",
              leadStart: prefix.length,
              clauseEnd: fulltext.length,
            },
            {
              type: "unverified",
              leadStart: prefix.length + 9,
              clauseEnd: fulltext.length,
            },
          ],
        },
      },
    },
    readMassime: async () =>
      await Promise.resolve([
        {
          massimaId: "m1",
          testo: { text: note },
          provisionCitations: [
            { type: "unverified", leadStart: 3, clauseEnd: note.length },
          ],
        },
      ]),
    readFulltext: async () =>
      await Promise.resolve({ type: "text", text: fulltext } as const),
  });
  const result = projectDecisionReader(
    { ...decisionWithBlocks([]), documentAst: null, fulltext, ...metadata },
    DOCUMENT_WINDOW_KIND.head,
  );
  expect(schemaIssues(result)).toEqual([]);
  expect(result.fulltext).not.toContain(passage);
  expect(result).toMatchObject({
    provisionQuotations: {
      items: [
        { quotation: passage },
        { quotation: "art. 2 della Reg. auton. Sardegna" },
        { target: { massimaNumber: "m1" }, quotation: "art. 7" },
      ],
      omitted: 0,
      unavailable: 0,
    },
  });
});

test("decision offsets are bounded and unavailable text is never replaced with an unrelated body", async () => {
  const span = { type: "unverified", leadStart: 0, clauseEnd: 5 };
  const metadata = {
    provisionCitations: [span, { ...span, leadStart: -1 }],
  };
  expect(
    await withProvisionQuotations({
      metadata,
      readFulltext: async () =>
        await Promise.resolve({
          type: "unavailable",
          reason: "read-failed",
        } as const),
    }),
  ).toMatchObject({
    provisionQuotations: { items: [], unavailable: 2 },
  });
  const repeated = Array.from({ length: 10_000 }, () => span);
  let reads = 0;
  const bounded = await withProvisionQuotations({
    metadata: {
      provisionCitations: [
        ...repeated,
        { ...span, leadStart: 5 },
        { ...span, clauseEnd: 65_537 },
        { ...span, leadStart: 0.1 },
        { ...span, leadStart: 6 },
      ],
    },
    readFulltext: async () => {
      reads++;
      return await Promise.resolve({ type: "text", text: "Art.1" } as const);
    },
  });
  expect(reads).toBe(1);
  expect(bounded).toMatchObject({
    provisionQuotations: { omitted: 9996, unavailable: 4 },
  });
  const ordinary = { title: "Ordinary metadata" };
  expect(
    await withProvisionQuotations({
      metadata: ordinary,
      readFulltext: async () => panic("Unexpected fulltext demand"),
    }),
  ).toEqual({ metadata: ordinary });
});

test("independent act mentions and unrelated metadata survive citation projection", async () => {
  const fields = {
    provisionMentions: [{ act: "Ley 12/1999", position: 7 }],
    year: 2026,
    title: "Ley 12/1999",
  };
  const stored = {
    ...fields,
    provisionCitations: [],
    provisionQuotations: ["stale"],
  };
  const projected = await withProvisionQuotations({
    metadata: {
      ...stored,
      archive: { ...stored, decision: stored, massime: [stored] },
    },
    readFulltext: async () => panic("Act mentions need no citation lookup"),
  });
  expect(projected).toEqual({
    metadata: {
      ...fields,
      archive: { ...fields, decision: fields, massime: [fields] },
    },
  });
});

test("archive projection preserves non-citation fields without requiring massime", async () => {
  for (const children of [{}, { massime: null }, { massime: [] }]) {
    const archive = { title: "T", ...children, year: 2026 };
    const readFulltext = async () => panic("Parsed records need no text");
    expect(
      await withProvisionQuotations({ metadata: { archive }, readFulltext }),
    ).toEqual({ metadata: { archive } });
    const parsed = { type: "parsed", text: "Art. 1" };
    expect(
      await withProvisionQuotations({
        metadata: {
          archive: {
            ...archive,
            decision: {
              provisionCitations: Array.from({ length: 6 }, () => parsed),
            },
          },
        },
        readFulltext,
      }),
    ).toEqual({
      metadata: { archive: { ...archive, decision: {} } },
      provisionQuotations: {
        items: Array.from({ length: 4 }, () => ({
          target: "decision",
          quotation: parsed.text,
        })),
        quoted: 4,
        omitted: 2,
        unavailable: 0,
      },
    });
  }
});

test("case-law-provision-quotation-byte-budget", async () => {
  await assertProperty(
    "case-law-provision-quotation-byte-budget",
    fc.asyncProperty(
      fc.array(fc.constantFrom("a", "é", "字", "😀"), {
        minLength: 1,
        maxLength: 8,
      }),
      fc.boolean(),
      async (chars, parsed) => {
        const unit = chars.join("");
        const text = unit.repeat(
          Math.floor(DECISION_READER_PROSE_BYTES / Buffer.byteLength(unit)) + 1,
        );
        const oversized = parsed
          ? { type: "parsed", text }
          : { type: "unverified", leadStart: 0, clauseEnd: text.length };
        const fits = "a".repeat(
          DECISION_READER_PROSE_BYTES - Buffer.byteLength(unit),
        );
        const metadata = await withProvisionQuotations({
          metadata: {
            italianArchive: {
              decision: {
                provisionCitations: [
                  oversized,
                  { type: "parsed", text: fits },
                  { type: "parsed", text: unit },
                  { type: "parsed", text: "X" },
                ],
              },
            },
          },
          readFulltext: async () =>
            await Promise.resolve({ type: "text", text } as const),
        });
        expect(metadata).toEqual({
          metadata: { italianArchive: { decision: {} } },
          provisionQuotations: {
            items: [
              { target: "decision", quotation: fits },
              { target: "decision", quotation: unit },
            ],
            quoted: 2,
            omitted: 2,
            unavailable: 0,
          },
        });
      },
    ),
    { numRuns: 40 },
  );
});

test("invalid text affects only unverified citations and child titles never consume quotation bytes", async () => {
  const span = { type: "unverified", leadStart: 0, clauseEnd: 2 };
  const title = "é".repeat(DECISION_READER_PROSE_BYTES);
  const metadata = await withProvisionQuotations({
    metadata: {
      italianArchive: { massimaCitationCount: 6 },
      archive: {
        year: 2026,
        title,
        decision: { year: 2025, provisionCitations: [span] },
      },
    },
    readMassime: async () =>
      await Promise.resolve([
        { massimaId: "0", testo: { text: "uncited sibling" }, title },
        {
          massimaId: "1",
          testo: { text: 42 },
          provisionCitations: [
            span,
            { type: "parsed", text: "GH" },
            span,
            span,
          ],
        },
        {
          massimaId: "2",
          title,
          testo: { text: "AB" },
          provisionCitations: [span],
        },
        {
          massimaId: "3",
          title: "É",
          testo: { text: "CD" },
          provisionCitations: [span],
        },
      ]),
    readFulltext: async () =>
      await Promise.resolve({ type: "text", text: "EF" } as const),
  });
  expect(metadata).toEqual({
    metadata: {
      italianArchive: { massimaCitationCount: 6 },
      archive: {
        year: 2026,
        decision: { year: 2025 },
        title,
      },
    },
    provisionQuotations: {
      items: [
        { target: "decision", quotation: "EF" },
        { target: { massimaNumber: "1" }, quotation: "GH" },
        { target: { massimaNumber: "2" }, quotation: "AB" },
        { target: { massimaNumber: "3" }, quotation: "CD" },
      ],
      quoted: 4,
      unavailable: 3,
      omitted: 0,
    },
  });
});

test("case-law-provision-byte-offsets", async () => {
  await assertProperty(
    "case-law-provision-byte-offsets",
    fc.property(
      fc.array(fc.constantFrom("a", "😀", "字", "é", "\ud800", "\udc00"), {
        minLength: 1,
        maxLength: 12,
      }),
      (chars) => {
        const text = chars.join("");
        const index = indexedProvisionText(
          text,
          Array.from({ length: text.length + 1 }, (_, i) => i),
        );
        for (let start = 0; start < text.length; start++) {
          for (let end = start + 1; end <= text.length; end++) {
            const citation = v.parse(provisionCitationSchema, {
              type: "unverified",
              leadStart: start,
              clauseEnd: end,
            });
            const quotation = text.slice(start, end);
            const bytes = Buffer.byteLength(quotation);
            const valid = text.isWellFormed() && quotation.isWellFormed();
            const { UNAVAILABLE, QUOTED, OMITTED } = PROVISION_QUOTATION_STATUS;
            expect(provisionCitationText(citation, index, bytes)).toEqual(
              valid ? { status: QUOTED, quotation } : { status: UNAVAILABLE },
            );
            expect(provisionCitationText(citation, index, bytes - 1)).toEqual({
              status: valid ? OMITTED : UNAVAILABLE,
            });
          }
        }
      },
    ),
  );
});

test("case-law-overlapping-multibyte-offsets", async () => {
  const check = async (unit: string, count: number) => {
    const text = unit.repeat(
      Math.floor(DECISION_READER_PROSE_BYTES / Buffer.byteLength(unit)) + 1,
    );
    let reads = 0;
    const metadata = await withProvisionQuotations({
      metadata: {
        provisionCitations: Array.from({ length: count }, () => ({
          type: "unverified",
          leadStart: 0,
          clauseEnd: text.length,
        })),
      },
      readFulltext: async () => {
        reads++;
        return await Promise.resolve({ type: "text", text } as const);
      },
    });
    expect(reads).toBe(1);
    expect(metadata).toEqual({
      metadata: {},
      provisionQuotations: {
        items: [],
        quoted: 0,
        omitted: count,
        unavailable: 0,
      },
    });
  };
  await check("é", 10_000);
  await assertProperty(
    "case-law-overlapping-multibyte-offsets",
    fc.asyncProperty(
      fc.constantFrom("字", "é😀", "😀"),
      fc.integer({ min: 1, max: 10_000 }),
      check,
    ),
    { numRuns: 10 },
  );
});

test("one sparse quotation in a 10 MiB document needs only its two endpoints", async () => {
  const prefix = "x".repeat(10 * 1024 * 1024);
  const text = `${prefix}Art. 2`;
  const result = await withProvisionQuotations({
    metadata: {
      provisionCitations: [
        {
          type: "unverified",
          leadStart: prefix.length,
          clauseEnd: text.length,
        },
      ],
    },
    readFulltext: async () =>
      await Promise.resolve({ type: "text", text } as const),
  });
  expect(result.provisionQuotations).toEqual({
    items: [{ target: "decision", quotation: "Art. 2" }],
    quoted: 1,
    omitted: 0,
    unavailable: 0,
  });
});

const expectQuotationReads = (
  projected: Awaited<ReturnType<typeof withProvisionQuotations>>,
  expected: NonNullable<typeof projected.provisionQuotations>,
) => {
  const reader = projectDecisionReader({
    ...decisionWithBlocks([]),
    ...projected,
  });
  expect(reader.provisionQuotations).toEqual(expected);
  const mcp = v.parse(READ_CASE_LAW_DECISION_PROJECTION, {
    items: [
      {
        status: DECISION_READ_STATUS.found,
        decisionId,
        decision: {
          decisionId,
          caseNumber: "1/2026",
          extractionWarnings: [],
          ...projected,
        },
      },
    ],
  });
  expect(mcp.items[0]).toMatchObject({
    decision: { provisionQuotations: expected },
  });
};

test("a corrupt linked count cannot inflate decision citation counts", async () => {
  const projected = await withProvisionQuotations({
    metadata: {
      italianArchive: { massimaCitationCount: Number.MAX_SAFE_INTEGER },
      provisionCitations: [null],
    },
    readMassime: async () => panic("Invalid counts cannot request linked rows"),
    readFulltext: async () => panic("Invalid citation cannot request text"),
  });
  expectQuotationReads(projected, {
    items: [],
    quoted: 0,
    omitted: 0,
    unavailable: 1,
    reason: "corrupt",
  });
});

test("repeated unidentified children leave only the stored shortfall", async () => {
  const child = {
    massimaId: 7,
    provisionCitations: [{ type: "parsed", text: "Art. 7" }],
  };
  const projected = await withProvisionQuotations({
    metadata: { italianArchive: { massimaCitationCount: 1 } },
    readMassime: async () => await Promise.resolve([child, child]),
    readFulltext: async () => panic("No decision citation"),
  });
  expectQuotationReads(projected, {
    items: [],
    quoted: 0,
    omitted: 0,
    unavailable: 1,
    reason: "corrupt",
  });
});

test("malformed parsed text is unavailable even after four complete quotations", async () => {
  const valid = { type: "parsed", text: "Art. 1" };
  const projected = await withProvisionQuotations({
    metadata: {
      provisionCitations: [
        { type: "parsed", text: "\ud800" },
        valid,
        valid,
        valid,
        valid,
        { type: "parsed", text: "\udc00" },
      ],
    },
    readFulltext: async () => panic("Parsed text needs no lookup"),
  });
  const expected = {
    items: Array.from({ length: 4 }, () => ({
      target: "decision" as const,
      quotation: valid.text,
    })),
    quoted: 4,
    omitted: 0,
    unavailable: 2,
  };
  expectQuotationReads(projected, expected);
});

test("one of two expected linked citations can be returned independently", async () => {
  const result = await withProvisionQuotations({
    metadata: {
      italianArchive: { massimaCitationCount: 2 },
      provisionCitations: [{ type: "parsed", text: "Art. 1" }],
    },
    readMassime: async () =>
      await Promise.resolve([
        {
          massimaId: "3",
          provisionCitations: [{ type: "parsed", text: "Art. 3" }],
        },
      ]),
    readFulltext: async () => panic("Parsed text needs no lookup"),
  });
  expect(result.provisionQuotations).toEqual({
    items: [
      { target: "decision", quotation: "Art. 1" },
      { target: { massimaNumber: "3" }, quotation: "Art. 3" },
    ],
    quoted: 2,
    omitted: 0,
    unavailable: 1,
  });
});

test("a repeated linked row cannot replace missing citations or erase repeated leads", async () => {
  const span = { type: "unverified", leadStart: 0, clauseEnd: 1 };
  const parsed = { type: "parsed", text: "Art. 4" };
  const child = {
    massimaId: "4",
    testo: { text: "a\ud800b" },
    provisionCitations: [parsed, parsed, span, { ...span, clauseEnd: 3 }],
  };
  const result = await withProvisionQuotations({
    metadata: { italianArchive: { massimaCitationCount: 5 } },
    readMassime: async () => await Promise.resolve([child, child]),
    readFulltext: async () => panic("No decision citation"),
  });
  const item = { target: { massimaNumber: "4" }, quotation: parsed.text };
  expect(result.provisionQuotations).toEqual({
    items: [item, item],
    quoted: 2,
    omitted: 0,
    unavailable: 3,
    reason: "corrupt",
  });
});
