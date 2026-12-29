import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { PROVISION_LINK_STATUS_TYPES } from "@stll/api-contract/provision-link-status";
import type { ParagraphBlock } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import { appFailure } from "../shared/app-error";
import {
  appendReaderPage,
  createReaderPager,
  isReaderCursorConflict,
  parseOpenDecision,
  parseReaderPage,
  resolveReaderRange,
} from "./model";
import type { ReaderPage, ReaderPager } from "./model";

const metadata = {
  extractionWarnings: [],
  decisionId: "00000000-0000-4000-8000-000000000001",
  caseNumber: "1 C 1/2026",
  caseNumberType: "case-number",
  courtAbbreviation: null,
  courtTier: "other",
  language: "cs",
  court: "Court",
  country: "CZ",
  date: null,
  ecli: null,
  url: "https://stella.example/decisions/1",
} satisfies ReaderPage["metadata"];
const paragraph = (number: number, text = `Paragraph ${number}`) =>
  ({
    id: `block-${number}`,
    anchorId: `publisher-${number}`,
    type: "paragraph",
    number,
    inlines: [{ type: "text", text }],
    plainText: text,
  }) satisfies ParagraphBlock;
const page = (
  content: Partial<
    Extract<ReaderPage["content"], { status: "available" }>
  > = {},
  pageMetadata: ReaderPage["metadata"] = metadata,
): ReaderPage => ({
  metadata: pageMetadata,
  content: {
    status: "available",
    phase: "blocks",
    items: [],
    blockFragments: [],
    citationAnchors: [],
    provisionAnchors: [],
    provisionStatus: null,
    nextCursor: null,
    limit: 60_000,
    ...content,
  },
});
const parsedPage = (pageMetadata: ReaderPage["metadata"]) => {
  const parsed = parseReaderPage(page({}, pageMetadata));
  if (parsed === undefined) {
    throw new TypeError("Reader page fixture failed schema validation");
  }
  return parsed;
};
const accept = (state: ReaderPager, next: ReaderPage) => {
  const result = appendReaderPage({
    state,
    page: next,
    cursor: state.nextCursor,
  });
  expect(result.status).toBe("accepted");
  if (result.status === "invalid") {
    throw new TypeError(result.reason);
  }
  return result.state;
};

describe("MCP decision reader paging", () => {
  test("the opening credit survives every block page without being repeated", () => {
    const sourceAttribution = {
      publisher: "Archiv",
      licence: null,
      adaptation: { type: "unmodified" },
    } as const;
    const first = accept(
      createReaderPager({ ...metadata, sourceAttribution }),
      page({ items: [paragraph(1)], nextCursor: "second" }),
    );
    const last = accept(first, page({ items: [paragraph(2)] }));
    expect(last.metadata.sourceAttribution).toEqual(sourceAttribution);
  });
  test("reader pages retain a single disclosure per further edition", () => {
    const primary = accept(
      createReaderPager(metadata),
      page({ items: [paragraph(1)], nextCursor: "second" }),
    );
    const other = accept(
      primary,
      page({ otherEdition: "19", items: [paragraph(2)], nextCursor: "third" }),
    );
    const json = JSON.stringify(paragraph(3));
    const fragment = { blockId: "block-3", totalChars: json.length };
    const pending = accept(
      other,
      page({
        otherEdition: "19",
        nextCursor: "fourth",
        blockFragments: [{ ...fragment, offset: 0, json: json.slice(0, 20) }],
      }),
    );
    const last = accept(
      pending,
      page({
        otherEdition: "19",
        blockFragments: [{ ...fragment, offset: 20, json: json.slice(20) }],
      }),
    );
    expect(last.blocks).toEqual([paragraph(1)]);
    expect(last.editions).toEqual([
      { sourceRowId: "19", blocks: [paragraph(2), paragraph(3)] },
    ]);
    expect(other.editions.at(0)?.blocks).toEqual([paragraph(2)]);
  });
  test("MCP reader fragments preserve blocks across every JSON split", async () => {
    await assertProperty(
      "MCP reader fragments preserve blocks across every JSON split",
      fc.property(fc.string({ maxLength: 80 }), fc.nat(), (text, offset) => {
        const block = paragraph(48, text);
        const json = JSON.stringify(block);
        const split = 1 + (offset % (json.length - 1));
        const fragment = { blockId: block.id, totalChars: json.length };
        const first = accept(
          createReaderPager(metadata),
          page({
            blockFragments: [
              { ...fragment, offset: 0, json: json.slice(0, split) },
            ],
            nextCursor: "continuation",
          }),
        );
        expect(first.blocks).toEqual([]);
        expect(first.complete).toBe(false);
        const second = accept(
          first,
          page({
            blockFragments: [
              { ...fragment, offset: split, json: json.slice(split) },
            ],
          }),
        );
        expect(second.blocks).toEqual([block]);
        expect(second.pendingFragment).toBeNull();
        expect(second.complete).toBe(true);
      }),
    );
  });
  test("anchor-only pages continue after blocks and preserve provision objects", () => {
    let state = accept(
      createReaderPager(metadata),
      page({ items: [paragraph(48)], nextCursor: "citations" }),
    );
    state = accept(
      state,
      page({
        phase: "citations",
        citationAnchors: [
          {
            pieceId: "block-48",
            start: 0,
            end: 3,
            citationId: "citation-1",
            decisionId: metadata.decisionId,
            url: null,
          },
        ],
        nextCursor: "provisions",
      }),
    );
    const provision = {
      document_id: metadata.decisionId,
      anchor: "par-1",
      cited_anchor: "par-1-1",
    };
    state = accept(
      state,
      page({
        phase: "provisions",
        provisionAnchors: [
          { pieceId: "block-48", start: 0, end: 3, provision, url: null },
        ],
      }),
    );
    expect(state.blocks).toEqual([paragraph(48)]);
    expect(state.citationAnchors).toHaveLength(1);
    expect(state.provisionAnchors.at(0)?.provision).toEqual(provision);
    expect(state.complete).toBe(true);
  });
  test("open range links survive pages whose metadata URL has no fragment", () => {
    const rangedMetadata = {
      ...metadata,
      url: `${metadata.url}#par=48-49`,
    };
    const state = accept(
      createReaderPager(rangedMetadata),
      page({ items: [paragraph(48)] }),
    );
    expect(state.metadata.url).toBe(rangedMetadata.url);
  });
  test("metadata warnings compare by value after page parsing", () => {
    const emptyPage = parsedPage({ ...metadata, extractionWarnings: [] });
    expect(
      appendReaderPage({
        state: createReaderPager(metadata),
        page: emptyPage,
        cursor: null,
      }).status,
    ).toBe("accepted");

    const warning = {
      rule: "html-tag",
      count: 1,
      firstOffsets: [12],
    } satisfies ReaderPage["metadata"]["extractionWarnings"][number];
    const warnedMetadata = { ...metadata, extractionWarnings: [warning] };
    const parsedWarningPage = parsedPage({
      ...warnedMetadata,
      extractionWarnings: [
        { ...warning, firstOffsets: [...warning.firstOffsets] },
      ],
    });
    const initial = createReaderPager(warnedMetadata);
    expect(
      appendReaderPage({
        state: initial,
        page: parsedWarningPage,
        cursor: null,
      }).status,
    ).toBe("accepted");

    const changedWarningPage = parsedPage({
      ...warnedMetadata,
      extractionWarnings: [{ ...warning, count: 2 }],
    });
    expect(
      appendReaderPage({
        state: initial,
        page: changedWarningPage,
        cursor: null,
      }).status,
    ).toBe("invalid");
  });
  test("target ranges resolve only after their court paragraphs have arrived", () => {
    const initial = accept(
      createReaderPager(metadata),
      page({ items: [paragraph(48)], nextCursor: "next" }),
    );
    expect(resolveReaderRange(initial, { from: 48, to: 49 })).toEqual({
      type: "not-found",
      missing: [49],
    });
    const complete = accept(initial, page({ items: [paragraph(49)] }));
    expect(resolveReaderRange(complete, { from: 48, to: 49 })).toEqual({
      type: "found",
      anchorIds: ["publisher-48", "publisher-49"],
      firstAnchorId: "publisher-48",
    });
  });
  test("invalid continuations leave the prior reader state intact", () => {
    const initial = accept(
      createReaderPager(metadata),
      page({ items: [paragraph(48)], nextCursor: "next" }),
    );
    const serialized = JSON.stringify(initial);
    const continuations = [
      page({ nextCursor: "next" }),
      page({ nextCursor: "" }),
      page({ items: [paragraph(48)] }),
      { ...page(), metadata: { ...metadata, court: "Other court" } },
      page({ phase: "citations", items: [paragraph(49)] }),
      page({
        blockFragments: [
          { blockId: "block-49", offset: 1, totalChars: 3, json: "{}" },
        ],
      }),
      page({
        blockFragments: [
          { blockId: "block-49", offset: 0, totalChars: 3, json: "{" },
        ],
      }),
      page({
        blockFragments: [
          { blockId: "block-49", offset: 0, totalChars: 2, json: "{}" },
        ],
      }),
    ];
    for (const next of continuations) {
      expect(
        appendReaderPage({ state: initial, page: next, cursor: "next" }).status,
      ).toBe("invalid");
      expect(JSON.stringify(initial)).toBe(serialized);
    }
    expect(
      appendReaderPage({ state: initial, page: page(), cursor: "wrong" })
        .status,
    ).toBe("invalid");
  });
  test("fragment gaps, identity changes and phase transitions are rejected", () => {
    const block = paragraph(48);
    const json = JSON.stringify(block);
    const first = accept(
      createReaderPager(metadata),
      page({
        blockFragments: [
          {
            blockId: block.id,
            offset: 0,
            totalChars: json.length,
            json: json.slice(0, 10),
          },
        ],
        nextCursor: "next",
      }),
    );
    for (const next of [
      page({ items: [paragraph(49)] }),
      page({ phase: "citations", nextCursor: "other" }),
      page({
        blockFragments: [
          {
            blockId: block.id,
            offset: 11,
            totalChars: json.length,
            json: json.slice(10),
          },
        ],
      }),
      page({
        blockFragments: [
          {
            blockId: "other",
            offset: 10,
            totalChars: json.length,
            json: json.slice(10),
          },
        ],
      }),
    ]) {
      expect(
        appendReaderPage({ state: first, page: next, cursor: "next" }).status,
      ).toBe("invalid");
    }
  });
  test("withheld and unavailable results discard previously loaded body text", () => {
    const initial = accept(
      createReaderPager(metadata),
      page({ items: [paragraph(48)], nextCursor: "next" }),
    );
    const withheldReason = {
      code: "source_licence",
      message: "Open in stella",
    } as const;
    const withheld = accept(initial, {
      metadata,
      content: { status: "withheld", withheldReason },
    });
    expect(withheld.status).toBe("withheld");
    expect(withheld.blocks).toEqual([]);
    expect(withheld.complete).toBe(true);
    if (withheld.status === "withheld") {
      expect(withheld.withheldReason).toEqual(withheldReason);
    }
    const unavailable = accept(initial, {
      metadata,
      content: { status: "unavailable" },
    });
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.blocks).toEqual([]);
  });
  test("generated tool schemas validate full producer-shaped payloads", () => {
    const next = page({ items: [paragraph(48)] });
    expect(parseReaderPage(next)).toEqual(next);
    expect(
      parseReaderPage({ ...next, metadata: { ...metadata, decisionId: 1 } }),
    ).toBeUndefined();
    expect(
      parseReaderPage({ metadata, content: { status: "available" } }),
    ).toBeUndefined();
    expect(
      parseOpenDecision({
        status: "withheld",
        metadata,
        withheldReason: { code: "source_licence", message: "Open in stella" },
      }),
    ).toBeDefined();
  });
});

test("cursor conflicts require a typed failed tool result", () => {
  const structuredContent = {
    appFailure: appFailure("conflict", "reader-conflict-fixture", true),
  };
  expect(isReaderCursorConflict({ isError: true, structuredContent })).toBe(
    true,
  );
  expect(isReaderCursorConflict({ isError: false, structuredContent })).toBe(
    false,
  );
  expect(
    isReaderCursorConflict({
      isError: true,
      structuredContent: {
        appFailure: appFailure(
          "unavailable",
          "reader-unavailable-fixture",
          true,
        ),
      },
    }),
  ).toBe(false);
  expect(
    isReaderCursorConflict({
      isError: true,
      structuredContent: {
        appFailure: { type: "conflict" },
      },
    }),
  ).toBe(false);
});
test.each(PROVISION_LINK_STATUS_TYPES)(
  "preserves %s status on an empty provision page",
  (type) => {
    let state = accept(
      createReaderPager(metadata),
      page({ nextCursor: "citations" }),
    );
    state = accept(
      state,
      page({ phase: "citations", nextCursor: "provisions" }),
    );
    state = accept(
      state,
      page({ phase: "provisions", provisionStatus: { type } }),
    );
    expect(state.provisionAnchors).toEqual([]);
    expect(state.provisionStatus).toEqual({ type });
    expect(state.complete).toBe(true);
  },
);
