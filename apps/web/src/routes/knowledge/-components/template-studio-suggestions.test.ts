import type { Node as PMNode } from "@tiptap/pm/model";
import { Schema } from "@tiptap/pm/model";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { createFolioAIEditSnapshot } from "@stll/folio-core/ai-edits";
import { schema as folioSchema } from "@stll/folio-core/prosemirror";
import {
  buildPositionalText,
  resolveSuggestionAnchor,
} from "@stll/folio-react";
import { assertProperty } from "@stll/property-testing";

import {
  buildOperationSpecs,
  buildReplacementSuggestions,
  extractCompletedStreamingOperations,
  extractFieldMarkerPath,
  operationFingerprint,
  placeStudioOperations,
  prepareStudioPreview,
  replaceStudioPreviews,
  resolveStudioSuggestions,
  reviewableStudioSuggestions,
  streamedStudioOperations,
  toTemplateEditOperation,
} from "./template-studio-suggestions";
import type {
  BuildReplaceSpecArgs,
  DocxEditOperation,
  ReplacementSpec,
} from "./template-studio-suggestions";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { content: "text*", group: "block" },
    text: {},
  },
});

const PROPERTY_MAX_PARAGRAPHS = 4;
const PROPERTY_MAX_SPECS = 6;
const PROPERTY_MAX_OCCUPIED_RANGES = 5;
const PROPERTY_MAX_RANGE_LENGTH = 32;
const PROPERTY_MAX_TEXT_PARTS = 18;
const PROPERTY_MAX_SEARCH_TOKENS = 4;
const PROPERTY_MIN_PARAGRAPHS = 1;
const PROPERTY_CONTEXT_CHARS = 24;
const SEARCH_TEXT_ATOMS = Object.freeze([
  "a",
  "Acme",
  "café",
  "Čapkovým",
  "e\u0301",
  "😀",
  " ",
  "+",
  "[",
  "\ud800",
  "\udc00",
  "\ufffd",
]);
const searchTextArbitrary = fc
  .array(fc.constantFrom(...SEARCH_TEXT_ATOMS), {
    maxLength: PROPERTY_MAX_TEXT_PARTS,
  })
  .map((parts) => parts.join(""));
const searchLiteralArbitrary = fc.constantFrom(
  "a",
  "Acme",
  "café",
  "Čapkov",
  "fé",
  "e\u0301",
  "😀",
  "+",
  "[",
  "",
);

const makeDoc = (paragraphs: string[]) =>
  schema.node(
    "doc",
    null,
    paragraphs.map((p) =>
      schema.node("paragraph", null, p.length === 0 ? [] : [schema.text(p)]),
    ),
  );

const spec = (partial: Partial<ReplacementSpec>): ReplacementSpec => ({
  id: partial.id ?? "op-1",
  literalText: partial.literalText ?? "",
  suggestedText: partial.suggestedText ?? "",
  topic: partial.topic ?? "t",
  rationale: partial.rationale ?? "",
  ...(partial.target === undefined ? {} : { target: partial.target }),
  ...(partial.scopeText === undefined ? {} : { scopeText: partial.scopeText }),
  ...(partial.display === undefined ? {} : { display: partial.display }),
  ...(partial.registerMeta === undefined
    ? {}
    : { registerMeta: partial.registerMeta }),
});

type PreviousSuggestionProjectionOptions = {
  doc: PMNode;
  occupiedRanges: readonly { from: number; to: number }[];
  specs: readonly ReplacementSpec[];
};

const previousSuggestionProjection = ({
  doc,
  occupiedRanges,
  specs,
}: PreviousSuggestionProjectionOptions) => {
  const positional = buildPositionalText(doc);
  const haystack = positional.text;
  const searchHaystack = haystack.toWellFormed();
  const suggestions: {
    contextAfter: string;
    contextBefore: string;
    originalText: string;
    range: { from: number; to: number };
    rationale: string;
    severity: "substantive";
    status: "pending";
    suggestedText: string;
    topic: string;
  }[] = [];
  const placedSpecIds = new Set<string>();
  const occupied = [...occupiedRanges];

  for (const candidateSpec of specs) {
    if (candidateSpec.literalText.length === 0) {
      continue;
    }

    let regionStart = 0;
    let regionEnd = haystack.length;
    if (
      candidateSpec.scopeText !== undefined &&
      candidateSpec.scopeText.length > 0
    ) {
      const normalizedScopeText = candidateSpec.scopeText.toWellFormed();
      const scopeIndex = searchHaystack.indexOf(normalizedScopeText);
      if (scopeIndex !== -1) {
        regionStart = scopeIndex;
        regionEnd = scopeIndex + normalizedScopeText.length;
      }
    }

    const normalizedLiteralText = candidateSpec.literalText.toWellFormed();
    let matchIndex = searchHaystack.indexOf(normalizedLiteralText, regionStart);
    while (
      matchIndex !== -1 &&
      matchIndex + normalizedLiteralText.length <= regionEnd
    ) {
      const from = positional.pmPositionAt(matchIndex);
      const to =
        positional.pmPositionAt(matchIndex + normalizedLiteralText.length - 1) +
        1;
      const overlaps = occupied.some(
        (range) => from < range.to && to > range.from,
      );
      if (!overlaps) {
        occupied.push({ from, to });
        placedSpecIds.add(candidateSpec.id);
        suggestions.push({
          contextBefore: haystack.slice(
            Math.max(0, matchIndex - PROPERTY_CONTEXT_CHARS),
            matchIndex,
          ),
          contextAfter: haystack.slice(
            matchIndex + normalizedLiteralText.length,
            matchIndex + normalizedLiteralText.length + PROPERTY_CONTEXT_CHARS,
          ),
          originalText: haystack.slice(
            matchIndex,
            matchIndex + normalizedLiteralText.length,
          ),
          range: { from, to },
          rationale: candidateSpec.rationale,
          severity: "substantive",
          status: "pending",
          suggestedText: candidateSpec.suggestedText,
          topic: candidateSpec.topic,
        });
      }
      matchIndex = searchHaystack.indexOf(
        normalizedLiteralText,
        matchIndex + normalizedLiteralText.length,
      );
    }
  }

  return {
    placedSpecIds: [...placedSpecIds],
    suggestions: suggestions.toSorted(
      (left, right) => left.range.from - right.range.from,
    ),
  };
};

describe("buildReplacementSuggestions", () => {
  test("a deletion that could remove either identical phrase retires both anchors", () => {
    const { suggestions } = buildReplacementSuggestions(
      makeDoc(["Ada and Ada"]),
      [spec({ literalText: "Ada", suggestedText: "{{signer}}" })],
    );
    const remaining = makeDoc(["Ada"]);
    expect(suggestions.map(resolveStudioSuggestions(remaining))).toEqual([
      null,
      null,
    ]);
  });

  test("matches the previous scoped, ordered literal-scan outputs for generated inputs", async () => {
    const generatedParagraphs = fc
      .array(
        fc.array(fc.constantFrom(...SEARCH_TEXT_ATOMS), {
          maxLength: PROPERTY_MAX_SEARCH_TOKENS,
        }),
        {
          minLength: PROPERTY_MIN_PARAGRAPHS,
          maxLength: PROPERTY_MAX_PARAGRAPHS,
        },
      )
      .map((paragraphs) => paragraphs.map((parts) => parts.join(" ")));
    const generatedSpecs = fc.array(
      fc.record({
        id: searchTextArbitrary,
        literalText: searchLiteralArbitrary,
        rationale: searchTextArbitrary,
        scopeText: fc.option(searchTextArbitrary, { nil: undefined }),
        suggestedText: searchTextArbitrary,
        topic: searchTextArbitrary,
      }),
      { maxLength: PROPERTY_MAX_SPECS },
    );
    const generatedOccupiedRanges = fc.array(
      fc.tuple(
        fc.nat({ max: PROPERTY_MAX_RANGE_LENGTH }),
        fc.nat({ max: PROPERTY_MAX_RANGE_LENGTH }),
      ),
      { maxLength: PROPERTY_MAX_OCCUPIED_RANGES },
    );

    await assertProperty(
      "matches the previous scoped, ordered literal-scan outputs for generated inputs",
      fc.property(
        generatedParagraphs,
        generatedSpecs,
        generatedOccupiedRanges,
        (paragraphs, rawSpecs, rawOccupiedRanges) => {
          const doc = makeDoc(paragraphs);
          const oracleSpecs = rawSpecs.map((candidate) => {
            const { scopeText, ...candidateFields } = candidate;
            return {
              ...candidateFields,
              literalText: candidate.literalText,
              ...(scopeText === undefined ? {} : { scopeText }),
            };
          });
          const maxPosition = doc.content.size;
          const occupiedRanges = rawOccupiedRanges.map(([start, length]) => {
            const from = start % (maxPosition + 1);
            const to = Math.min(maxPosition, from + length);
            return { from, to };
          });
          const expected = previousSuggestionProjection({
            doc,
            occupiedRanges,
            specs: oracleSpecs,
          });
          const actual = buildReplacementSuggestions(doc, oracleSpecs, {
            occupiedRanges,
          });

          expect(actual.placedSpecIds).toEqual(new Set(expected.placedSpecIds));
          expect(
            actual.suggestions.map(
              ({
                contextAfter,
                contextBefore,
                originalText,
                range,
                rationale,
                severity,
                status,
                suggestedText,
                topic,
              }) => ({
                contextAfter,
                contextBefore,
                originalText,
                range,
                rationale,
                severity,
                status,
                suggestedText,
                topic,
              }),
            ),
          ).toEqual(expected.suggestions);
        },
      ),
    );
  });

  test("contexts come from positional text so anchors re-resolve", () => {
    const doc = makeDoc(["Seller: Acme Inc.", "Buyer: Beta s.r.o."]);
    const { suggestions } = buildReplacementSuggestions(doc, [
      spec({ literalText: "Beta s.r.o.", suggestedText: "{{buyer.name}}" }),
    ]);

    expect(suggestions).toHaveLength(1);
    const suggestion = suggestions[0];
    if (!suggestion) {
      throw new Error("expected a suggestion");
    }
    // The context window crosses the block boundary — positional text
    // joins blocks with "\n"; any other separator breaks re-anchoring.
    expect(suggestion.contextBefore).toContain("\n");
    expect(suggestion.contextBefore.endsWith("Buyer: ")).toBe(true);
    const anchor = resolveSuggestionAnchor(doc, suggestion);
    expect(anchor).toEqual(suggestion.range);
    expect(
      doc.textBetween(suggestion.range.from, suggestion.range.to, "\n"),
    ).toBe("Beta s.r.o.");
  });

  test("scopeText confines the search to the operation's block", () => {
    const doc = makeDoc([
      "Acme Inc. delivers the goods.",
      "Acme Inc. signs below.",
    ]);
    const { suggestions, placedSpecIds } = buildReplacementSuggestions(doc, [
      spec({
        id: "op-second-block",
        literalText: "Acme Inc.",
        suggestedText: "{{company.name}}",
        scopeText: "Acme Inc. signs below.",
      }),
    ]);

    expect(placedSpecIds.has("op-second-block")).toBe(true);
    expect(suggestions).toHaveLength(1);
    expect(
      doc.textBetween(
        suggestions[0]?.range.from ?? 0,
        suggestions[0]?.range.to ?? 0,
        "\n",
      ),
    ).toBe("Acme Inc.");
    // Anchored in the second paragraph, not the first occurrence.
    expect(suggestions[0]?.contextBefore ?? "").toContain("goods.");
  });

  test("well-forms malformed text for matching and never matches half an astral character", () => {
    for (const malformedText of ["left\ud800right", "left\udc00right"]) {
      const malformedDocument = makeDoc([malformedText]);
      const replacementSuggestions = buildReplacementSuggestions(
        malformedDocument,
        [spec({ literalText: "\ufffd", suggestedText: "replacement" })],
      );
      expect(replacementSuggestions.suggestions).toHaveLength(1);
      const suggestion = replacementSuggestions.suggestions[0];
      if (!suggestion) {
        throw new Error("expected a malformed-text suggestion");
      }
      expect(suggestion.originalText).toBe(malformedText.slice(4, 5));
      expect(resolveSuggestionAnchor(malformedDocument, suggestion)).toEqual(
        suggestion.range,
      );
    }

    const astralDocument = makeDoc(["😀"]);
    expect(
      buildReplacementSuggestions(astralDocument, [
        spec({ literalText: "\ud83d", suggestedText: "high half" }),
        spec({ id: "low", literalText: "\ude00", suggestedText: "low half" }),
      ]).suggestions,
    ).toEqual([]);
  });

  test("unmatched literals report as not placed; matched specs map every occurrence without overlap", () => {
    const doc = makeDoc(["Jan Novak and Jan Novak agree."]);
    const { suggestions, placedSpecIds } = buildReplacementSuggestions(doc, [
      spec({
        id: "op-name",
        literalText: "Jan Novak",
        suggestedText: "{{party.name}}",
      }),
      // Overlaps the first spec's spans — first spec wins per range.
      spec({ id: "op-overlap", literalText: "Novak and Jan" }),
      spec({ id: "op-missing", literalText: "Not in the document" }),
    ]);

    expect(suggestions).toHaveLength(2);
    expect(placedSpecIds.has("op-name")).toBe(true);
    expect(placedSpecIds.has("op-overlap")).toBe(false);
    expect(placedSpecIds.has("op-missing")).toBe(false);
  });
});

const buildReplaceSpec = (args: BuildReplaceSpecArgs): ReplacementSpec =>
  spec({
    id: args.id,
    literalText: args.find,
    suggestedText: args.replace,
    topic: args.area,
  });

const studioDoc = (...texts: string[]) =>
  folioSchema.node(
    "doc",
    undefined,
    texts.map((text, index) =>
      folioSchema.node("paragraph", { paraId: `B${index + 1}` }, [
        folioSchema.text(text),
      ]),
    ),
  );

const studioReplacement = {
  id: "seller",
  type: "replaceInBlock",
  blockId: "B1",
  find: "Silverbrook",
  replace: "{{seller.name}}",
  severity: "low",
  area: "Names",
} as const;

test("completed streamed operations and final placements both require the sent document and a matching precondition", () => {
  const live = createFolioAIEditSnapshot(studioDoc("Silverbrook"));
  const stale = {
    ...studioReplacement,
    precondition: { blockContentHash: "0123456789abcdef0123456789abcdef" },
  };
  const streamed = extractCompletedStreamingOperations({
    operations: [stale, {}],
  });
  const final = toTemplateEditOperation(stale);
  if (!final) {
    throw new TypeError("Expected a text replacement");
  }
  for (const operations of [streamed, [final]]) {
    const result = buildOperationSpecs({
      operations,
      sent: live,
      live,
      buildReplaceSpec,
    });
    expect(result.specs).toEqual([]);
    expect(result.skipped).toEqual([
      { id: "seller", reason: "preconditionFailed" },
    ]);
  }
  const missing = buildOperationSpecs({
    operations: [studioReplacement],
    sent: null,
    live,
    buildReplaceSpec,
  });
  expect(missing.specs).toEqual([]);
  expect(missing.skipped).toEqual([{ id: "seller", reason: "changedBlock" }]);
});

test("a refused preview frees its span for a valid sibling in the final batch", () => {
  const doc = studioDoc("Seller: Silverbrook");
  const options = {
    doc,
    sent: createFolioAIEditSnapshot(doc),
    toolCallId: "call",
    buildReplaceSpec,
  };
  const sibling = {
    ...studioReplacement,
    id: "buyer",
    replace: "{{buyer.name}}",
  };
  const prior = prepareStudioPreview(
    { ...options, operations: [studioReplacement, sibling], decorations: [] },
    undefined,
  );
  if (!prior) {
    throw new TypeError("Expected initial preview");
  }
  expect(prior.decorations.map((item) => item.suggestedText)).toEqual([
    "{{seller.name}}",
  ]);
  expect(reviewableStudioSuggestions(prior.decorations)).toEqual([]);
  const final = placeStudioOperations({
    ...options,
    operations: [
      {
        ...studioReplacement,
        precondition: { blockContentHash: "0123456789abcdef0123456789abcdef" },
      },
      sibling,
    ],
    decorations: prior.decorations,
  });
  expect(final.skipped).toEqual([
    { id: "seller", reason: "preconditionFailed" },
  ]);
  expect(final.queued).toEqual([{ id: "buyer" }]);
  const ready = replaceStudioPreviews(
    prior.decorations,
    "call",
    final.suggestions,
  );
  expect(
    reviewableStudioSuggestions(ready).map((item) => item.suggestedText),
  ).toEqual(["{{buyer.name}}"]);
});

test("a validated call displaces overlapping sibling previews without inheriting their metadata", () => {
  const doc = studioDoc("Silverbrook Pinecroft Harborstone");
  const registered: string[] = [];
  const options = {
    doc,
    sent: createFolioAIEditSnapshot(doc),
    buildReplaceSpec: (args: BuildReplaceSpecArgs) => ({
      ...buildReplaceSpec(args),
      registerMeta: (id: string) => {
        registered.push(id);
      },
    }),
  };
  const existing = placeStudioOperations({
    ...options,
    toolCallId: "existing",
    decorations: [],
    operations: [{ ...studioReplacement, id: "keep", find: "Harborstone" }],
  });
  const provisional = [
    { ...studioReplacement, id: "silverbrook" },
    { ...studioReplacement, id: "pinecroft", find: "Pinecroft" },
  ];
  const first = prepareStudioPreview(
    {
      ...options,
      toolCallId: "first",
      decorations: existing.suggestions,
      operations: provisional,
    },
    undefined,
  );
  if (!first) {
    throw new TypeError("Expected first call previews");
  }
  expect(first.decorations.map((item) => item.originalText)).toEqual([
    "Silverbrook",
    "Pinecroft",
  ]);
  const before = replaceStudioPreviews(
    existing.suggestions,
    "first",
    first.decorations,
  );
  const second = {
    ...options,
    toolCallId: "second",
    decorations: before,
    operations: [
      { ...studioReplacement, id: "claim", find: "brook" },
      { ...studioReplacement, id: "blocked", find: "Harborstone" },
    ],
  };
  const blocked = prepareStudioPreview(second, undefined);
  expect(blocked?.decorations).toEqual([]);
  expect(
    prepareStudioPreview(
      {
        ...second,
        decorations: replaceStudioPreviews(before, "first", []),
      },
      blocked?.preview,
    )?.decorations.map((item) => item.originalText),
  ).toEqual(["brook"]);
  expect(registered).toEqual(existing.suggestions.map((item) => item.id));
  const result = placeStudioOperations(second);
  expect(result.queued).toEqual([{ id: "claim" }]);
  expect(result.skipped).toEqual([{ id: "blocked", reason: "missingFind" }]);
  const after = replaceStudioPreviews(before, "second", result.suggestions);
  expect(after.filter((item) => item.previewCallId === "first")).toEqual(
    first.decorations.slice(1),
  );
  const ready = [...existing.suggestions, ...result.suggestions];
  expect(reviewableStudioSuggestions(after)).toEqual(ready);
  expect(registered).toEqual(ready.map((item) => item.id));
  expect(replaceStudioPreviews(after, "first", [])).toEqual(ready);
});

test("streamed call prefixes never overlap and a shifted paragraph is reprojected", async () => {
  await assertProperty(
    "streamed call prefixes never overlap and a shifted paragraph is reprojected",
    fc.property(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
      fc.integer({ min: 1, max: 32 }),
      (deltas, width) => {
        const doc = studioDoc("A", "Silverbrook");
        const sent = createFolioAIEditSnapshot(doc);
        const operations = deltas.map((stale, index) => ({
          ...studioReplacement,
          id: String(index),
          blockId: "B2",
          ...(stale && {
            precondition: {
              blockContentHash: "0123456789abcdef0123456789abcdef",
            },
          }),
        }));
        const options = {
          sent,
          toolCallId: "call",
          buildReplaceSpec,
          operations,
        };
        const first = prepareStudioPreview(
          {
            ...options,
            doc,
            operations: operations.slice(0, 1),
            decorations: [],
          },
          undefined,
        );
        if (!first) {
          throw new TypeError("Expected first prefix");
        }
        const extended =
          prepareStudioPreview(
            { ...options, doc, decorations: first.decorations },
            first.preview,
          ) ?? first;
        const expected = deltas.every(Boolean) ? 0 : 1;
        expect(extended.decorations).toHaveLength(expected);
        expect(
          prepareStudioPreview(
            { ...options, doc, decorations: extended.decorations },
            extended.preview,
          ),
        ).toBeNull();
        const shifted = studioDoc("A".repeat(width + 1), "Silverbrook");
        const rebuilt = prepareStudioPreview(
          { ...options, doc: shifted, decorations: extended.decorations },
          extended.preview,
        );
        expect(rebuilt?.decorations.map((item) => item.range.from)).toEqual(
          expected === 0 ? [] : [shifted.child(0).nodeSize + 1],
        );
        expect(replaceStudioPreviews(extended.decorations, "call", [])).toEqual(
          [],
        );
      },
    ),
  );
});

test("a preceding edit shifts the final placement even if the target text stays unchanged", () => {
  const oldDoc = studioDoc("Seller", "Silverbrook");
  const sent = createFolioAIEditSnapshot(oldDoc);
  const operation = { ...studioReplacement, blockId: "B2" };
  for (const doc of [oldDoc, studioDoc("Seller and buyer", "Silverbrook")]) {
    const live = createFolioAIEditSnapshot(doc);
    const { specs } = buildOperationSpecs({
      operations: [operation],
      sent,
      live,
      buildReplaceSpec,
    });
    const { suggestions } = buildReplacementSuggestions(doc, specs);
    expect(suggestions.map((item) => item.range.from)).toEqual([
      doc.child(0).nodeSize + 1,
    ]);
  }
});

test("a whole paragraph in a table cell remains inside its target bounds", () => {
  const cell = folioSchema.node("tableCell", undefined, [
    studioDoc("Silverbrook").child(0),
  ]);
  const row = folioSchema.node("tableRow", undefined, [cell]);
  const doc = folioSchema.node("doc", undefined, [
    folioSchema.node("table", undefined, [row]),
  ]);
  const live = createFolioAIEditSnapshot(doc);
  const { specs } = buildOperationSpecs({
    operations: [studioReplacement],
    sent: live,
    live,
    buildReplaceSpec,
  });
  const { suggestions } = buildReplacementSuggestions(doc, specs);
  expect(
    suggestions.map((item) => doc.textBetween(item.range.from, item.range.to)),
  ).toEqual(["Silverbrook"]);
});

test("an edit stays in the addressed paragraph even with identical text elsewhere", () => {
  const doc = studioDoc("Silverbrook delivers.", "Silverbrook delivers.");
  const snapshot = createFolioAIEditSnapshot(doc);
  const { specs } = buildOperationSpecs({
    operations: [
      {
        type: "replaceInBlock",
        blockId: "B2",
        find: "Silverbrook",
        replace: "Pinecroft",
      },
    ],
    sent: snapshot,
    live: snapshot,
    buildReplaceSpec,
  });
  const { suggestions } = buildReplacementSuggestions(doc, specs);
  expect(suggestions.map((item) => item.range.from)).toEqual([
    doc.child(0).nodeSize + 1,
  ]);
});

test("a changed block cannot borrow a matching literal from another paragraph", () => {
  const sent = createFolioAIEditSnapshot(
    studioDoc("Silverbrook", "Silverbrook"),
  );
  const doc = studioDoc("Pinecroft", "Silverbrook");
  const live = createFolioAIEditSnapshot(doc);
  const operation = {
    type: "replaceInBlock",
    id: "seller",
    blockId: "B1",
    find: "Silverbrook",
    replace: "Harborstone",
  } as const;
  const { specs, skipped } = buildOperationSpecs({
    operations: [operation],
    sent,
    live,
    buildReplaceSpec,
  });
  expect(skipped).toEqual([{ id: "seller", reason: "changedBlock" }]);
  expect(buildReplacementSuggestions(doc, specs).suggestions).toEqual([]);
});

describe("buildOperationSpecs", () => {
  test("replaceInBlock with an unknown blockId cannot target another paragraph", () => {
    const doc = makeDoc(["KRS register.", "Company KRS no. 0001952764."]);
    const operation: DocxEditOperation = {
      type: "replaceInBlock",
      blockId: "not-in-any-snapshot",
      find: "0001952764",
      replace: "{{company.krs}}",
      severity: "medium",
      area: "Identifiers",
    };

    const { specs, skipped } = buildOperationSpecs({
      operations: [operation],
      sent: { blocks: [], anchors: {} },
      live: { blocks: [], anchors: {} },
      buildReplaceSpec,
    });

    expect(skipped).toEqual([
      { id: "tpl-edit-1-not-in-any-snapshot", reason: "missingBlock" },
    ]);
    expect(specs).toEqual([]);
    expect(buildReplacementSuggestions(doc, specs).suggestions).toEqual([]);
  });

  test("replaceBlock and deleteBlock still need the snapshot block for their literal", () => {
    const { specs, skipped } = buildOperationSpecs({
      operations: [
        {
          type: "replaceBlock",
          blockId: "unknown-a",
          text: "New text.",
          severity: "high",
          area: "General",
        },
        {
          type: "deleteBlock",
          blockId: "unknown-b",
          severity: "low",
          area: "General",
        },
      ],
      sent: { blocks: [], anchors: {} },
      live: { blocks: [], anchors: {} },
      buildReplaceSpec,
    });

    expect(specs).toHaveLength(0);
    expect(skipped).toEqual([
      { id: "tpl-edit-1-unknown-a", reason: "missingBlock" },
      { id: "tpl-edit-2-unknown-b", reason: "missingBlock" },
    ]);
  });

  test("startIndex keeps spec ids aligned with the full operation list", () => {
    const { specs } = buildOperationSpecs({
      operations: [
        {
          type: "replaceInBlock",
          blockId: "B1",
          find: "Silverbrook",
          replace: "{{seller.name}}",
          severity: "low",
          area: "Names",
        },
      ],
      startIndex: 4,
      sent: createFolioAIEditSnapshot(studioDoc("Silverbrook delivers.")),
      live: createFolioAIEditSnapshot(studioDoc("Silverbrook delivers.")),
      buildReplaceSpec,
    });

    expect(specs[0]?.id).toBe("tpl-edit-5-B1");
    expect(specs.at(0)?.target).toEqual({
      from: 0,
      to: studioDoc("Silverbrook delivers.").content.size,
    });
  });
});

describe("buildReplacementSuggestions occupiedRanges", () => {
  test("pre-claimed spans are skipped so progressive batches stay duplicate-free", () => {
    const doc = makeDoc(["Acme Inc. delivers. Acme Inc. signs."]);
    const firstPass = buildReplacementSuggestions(doc, [
      spec({ id: "op-1", literalText: "Acme Inc." }),
    ]);
    expect(firstPass.suggestions).toHaveLength(2);

    const secondPass = buildReplacementSuggestions(
      doc,
      [spec({ id: "op-1-again", literalText: "Acme Inc." })],
      { occupiedRanges: firstPass.suggestions.map((s) => s.range) },
    );
    expect(secondPass.suggestions).toHaveLength(0);
    expect(secondPass.placedSpecIds.size).toBe(0);
  });
});

test("a late batch refusal removes only its previews and never exposes them for acceptance", () => {
  const { suggestions } = buildReplacementSuggestions(makeDoc(["A B C"]), [
    spec({ id: "a", literalText: "A", suggestedText: "Alpha" }),
    spec({ id: "b", literalText: "B", suggestedText: "Beta" }),
    spec({ id: "c", literalText: "C", suggestedText: "Gamma" }),
  ]);
  expect(suggestions).toHaveLength(3);
  const pending = suggestions.map((item, index) =>
    index === 0 ? item : { ...item, previewCallId: String(index) },
  );
  expect(reviewableStudioSuggestions(pending)).toEqual(suggestions.slice(0, 1));
  const declined = replaceStudioPreviews(pending, "1", []);
  expect(declined).toEqual(pending.filter((_, index) => index !== 1));
  // An OK tool with no executed batch supplies no final suggestions.
  const unplaced = replaceStudioPreviews(declined, "2", []);
  expect(unplaced).toEqual(suggestions.slice(0, 1));
  expect(replaceStudioPreviews(unplaced, "2", [])).toBe(unplaced);
});

describe("extractCompletedStreamingOperations", () => {
  const completeOp: DocxEditOperation = {
    type: "replaceInBlock",
    blockId: "B1",
    find: "Acme",
    replace: "{{seller.name}}",
    severity: "low",
    area: "Names",
  };

  const streaming = { status: "streaming", turnAbandoned: false } as const;
  const preview = (input: unknown) =>
    streamedStudioOperations(
      streaming,
      { state: "input-streaming", input, arguments: "" },
      false,
    );
  test("a completed preview retires on stop or idle unless a live executor still owns it", () => {
    const complete = { state: "input-complete", arguments: "{}" } as const;
    const ready = { status: "ready", turnAbandoned: false } as const;
    expect(streamedStudioOperations(ready, complete, false)).toBeNull();
    expect(streamedStudioOperations(ready, complete, true)).toEqual([]);
    expect(
      streamedStudioOperations(
        { ...streaming, turnAbandoned: true },
        complete,
        true,
      ),
    ).toBeNull();
    expect(
      streamedStudioOperations(
        { status: "error", turnAbandoned: false },
        complete,
        true,
      ),
    ).toBeNull();
  });
  test("partial strings preserve earlier previews until the scope changes", () => {
    const prefix = `{"operations":[${JSON.stringify(completeOp)},`;
    expect(preview(`${prefix}{"type":"rep`)).toEqual([completeOp]);
    expect(
      streamedStudioOperations(
        streaming,
        { state: "input-streaming", arguments: `${prefix}{"type":"rep` },
        false,
      ),
    ).toEqual([completeOp]);
    expect(preview("{")).toEqual([]);
    expect(preview(`${prefix}{}],"story":{"type":"hea`)).toBeNull();
    expect(
      preview({ operations: [completeOp, {}], existingRevisions: "allow" }),
    ).toBeNull();
  });
  test("returns every element except the trailing (possibly partial) one", () => {
    const operations = extractCompletedStreamingOperations({
      operations: [
        completeOp,
        { ...completeOp, blockId: "B2" },
        { type: "replaceInBlock", blockId: "B3", find: "Bet" },
      ],
    });
    expect(operations).toHaveLength(2);
    const second = operations.at(1);
    // Narrow on the discriminator: range-addressed ops carry no blockId.
    expect(second?.type === "replaceInBlock" ? second.blockId : null).toBe(
      "B2",
    );
  });

  test("stops at the first malformed element to keep indices aligned", () => {
    const operations = extractCompletedStreamingOperations({
      operations: [
        { type: "replaceInBlock", blockId: "B1" },
        completeOp,
        { trailing: true },
      ],
    });
    expect(operations).toHaveLength(0);
  });

  test("non-object input and missing operations yield nothing", () => {
    expect(extractCompletedStreamingOperations(undefined)).toEqual([]);
    expect(extractCompletedStreamingOperations("{")).toEqual([]);
    expect(extractCompletedStreamingOperations({})).toEqual([]);
    expect(extractCompletedStreamingOperations({ operations: "x" })).toEqual(
      [],
    );
    expect(extractCompletedStreamingOperations({ operations: [] })).toEqual([]);
  });
});

describe("operationFingerprint", () => {
  test("is key-order insensitive and value sensitive", () => {
    const streamed: DocxEditOperation = {
      type: "replaceInBlock",
      blockId: "B1",
      find: "Acme",
      replace: "{{seller.name}}",
      severity: "low",
      area: "Names",
    };
    const finalized: DocxEditOperation = {
      area: "Names",
      severity: "low",
      replace: "{{seller.name}}",
      find: "Acme",
      blockId: "B1",
      type: "replaceInBlock",
    };
    expect(operationFingerprint(streamed)).toBe(
      operationFingerprint(finalized),
    );
    expect(operationFingerprint({ ...streamed, replace: "other" })).not.toBe(
      operationFingerprint(finalized),
    );
  });

  test("a streamed operation (no id) fingerprints the same as its folio-parsed counterpart (minted id)", () => {
    // Genuine streamed-ingestion path: `extractCompletedStreamingOperations`
    // never mints an `id` — folio's own parser does that once the call
    // input is complete. The two representations of the same edit must
    // still de-duplicate against each other, so the fingerprint must
    // ignore `id`.
    const [streamed] = extractCompletedStreamingOperations({
      operations: [
        {
          type: "replaceInBlock",
          blockId: "B1",
          find: "Acme",
          replace: "{{seller.name}}",
          severity: "low",
          area: "Names",
        },
        // Trailing element makes the first one "completed".
        { type: "replaceInBlock", blockId: "B2" },
      ],
    });
    if (!streamed) {
      throw new Error("expected a streamed operation");
    }
    expect(streamed.id).toBeUndefined();

    const parsed: DocxEditOperation = { ...streamed, id: "minted-op-id" };

    expect(operationFingerprint(streamed)).toBe(operationFingerprint(parsed));
  });

  test("a streamed plain-string comment fingerprints the same as folio's wrapped comment", () => {
    // The tool contract lets the model write `comment` as a string; folio's
    // parser wraps it into `{ text }`. The streamed side must wrap too, or
    // every commented op would be re-placed after the parse.
    const [streamed] = extractCompletedStreamingOperations({
      operations: [
        {
          type: "deleteBlock",
          blockId: "B1",
          comment: "Duplicate clause",
          severity: "medium",
          area: "Wording",
        },
        { type: "deleteBlock", blockId: "B2" },
      ],
    });
    if (!streamed) {
      throw new Error("expected a streamed operation");
    }
    expect(streamed.comment).toEqual({ text: "Duplicate clause" });

    const parsed: DocxEditOperation = {
      id: "minted-op-id",
      type: "deleteBlock",
      blockId: "B1",
      comment: { text: "Duplicate clause" },
      severity: "medium",
      area: "Wording",
    };
    expect(operationFingerprint(streamed)).toBe(operationFingerprint(parsed));
  });
});

describe("extractFieldMarkerPath", () => {
  test("accepts exactly one value marker (whitespace tolerated)", () => {
    expect(extractFieldMarkerPath("{{company.name}}")).toBe("company.name");
    expect(extractFieldMarkerPath("  {{ signing_date }}  ")).toBe(
      "signing_date",
    );
    expect(extractFieldMarkerPath("{{ fee | number | min(0) }}")).toBe("fee");
  });

  test("rejects non-marker replacements, tags, and invalid paths", () => {
    expect(extractFieldMarkerPath("Example Ltd.")).toBeNull();
    expect(extractFieldMarkerPath("{{a}} and {{b}}")).toBeNull();
    expect(extractFieldMarkerPath("{{attorneys[0].name}}")).toBeNull();
    expect(extractFieldMarkerPath("{% if condition %}")).toBeNull();
    expect(extractFieldMarkerPath('{{ clause("Liability") }}')).toBeNull();
    expect(extractFieldMarkerPath("{{ loop.index }}")).toBeNull();
  });
});
