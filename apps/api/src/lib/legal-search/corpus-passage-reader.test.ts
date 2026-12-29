import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import { caseLawPayloadOwnerFromSelection } from "@/api/lib/case-law/payload-read-admission";
import { chunkDocument } from "@/api/lib/corpus-index/chunking";
import { caseLawIndexText } from "@/api/lib/legal-search/case-law-index-text";
import {
  type CorpusPayloadSource,
  readCorpusPassages,
  selectCorpusPassage,
} from "@/api/lib/legal-search/corpus-passage-reader";

/**
 * The fixture is asserted against `chunkDocument` rather than a hand-copied
 * string, so a returned passage is the chunker's passage by construction.
 */

const flushMicrotasks = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) {
    await Promise.resolve();
  }
};

const paragraph = (index: number, plainText: string): Block => ({
  id: `p${index}`,
  anchorId: `p${index}-anchor`,
  type: "paragraph",
  inlines: [{ type: "text", text: plainText }],
  plainText,
});

const astOf = (blocks: Block[]): DocumentAst => ({
  version: 1,
  source: { system: "test", documentId: "d", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks,
});

const DECISION_ID = "decision-1";
const TEXT_KEY = "corpus/decision-1/text";
const AST_KEY = "corpus/decision-1/ast";
/** A packed address: the form a reader has to ask the denial table about. */
const PACKED_KEY = `pack:CZE/pack-1.stlpack@0+64#${"a".repeat(64)}`;

// Long enough that the chunker closes a passage between them, so the fixture
// has more than one anchor to address.
const ast = astOf([
  paragraph(0, `Úvodní odstavec rozhodnutí. ${"text ".repeat(120)}`),
  paragraph(1, `Odůvodnění soudu. ${"slovo ".repeat(120)}`),
  paragraph(2, `Závěrečný výrok. ${"konec ".repeat(120)}`),
]);
const fallbackText = "Nestrukturovaný text bez AST.";

const { chunks } = caseLawIndexText({ ast, text: fallbackText });

const source: CorpusPayloadSource = {
  readText: async (key) =>
    key === TEXT_KEY
      ? fallbackText
      : Promise.reject(new Error(`unexpected text key: ${key}`)),
  readAst: async (key) =>
    key === AST_KEY
      ? ast
      : Promise.reject(new Error(`unexpected ast key: ${key}`)),
};

const pointers = [
  {
    documentId: DECISION_ID,
    owner: caseLawPayloadOwnerFromSelection({
      decisionId: DECISION_ID,
      generation: "fixture",
    }),
    textS3Key: TEXT_KEY,
    astS3Key: AST_KEY,
  },
];

describe("selectCorpusPassage", () => {
  test("returns the passage the anchor opens, as the chunker cut it", () => {
    const second = chunks.at(1);
    expect(second?.anchorId).toBeString();

    expect(
      selectCorpusPassage({
        ast,
        text: fallbackText,
        anchorId: second?.anchorId ?? "",
      }),
    ).toEqual({
      status: "found",
      seq: second?.seq ?? -1,
      text: second?.text ?? "",
    });
  });

  test("reports an anchor no passage opens", () => {
    expect(
      selectCorpusPassage({ ast, text: fallbackText, anchorId: "p9-anchor" }),
    ).toEqual({
      status: "anchor_not_found",
    });
  });

  test("falls back to the plain text when the AST is unusable", () => {
    expect(
      selectCorpusPassage({
        ast: {},
        text: fallbackText,
        anchorId: "p0-anchor",
      }),
    ).toEqual({ status: "anchor_not_found" });
  });
});

describe("readCorpusPassages", () => {
  test("answers in request order and reads a document's payload once", async () => {
    let textReads = 0;
    let astReads = 0;
    const counting: CorpusPayloadSource = {
      readText: async (key, owner) => {
        textReads += 1;
        return await source.readText(key, owner);
      },
      readAst: async (key, owner) => {
        astReads += 1;
        return await source.readAst(key, owner);
      },
    };
    const first = chunks.at(0);
    const second = chunks.at(1);

    const results = await readCorpusPassages({
      requests: [
        { documentId: DECISION_ID, anchorId: second?.anchorId ?? "" },
        { documentId: DECISION_ID, anchorId: first?.anchorId ?? "" },
      ],
      pointers,
      source: counting,
    });

    expect(results).toEqual([
      {
        status: "found",
        documentId: DECISION_ID,
        seq: second?.seq ?? -1,
        text: second?.text ?? "",
      },
      {
        status: "found",
        documentId: DECISION_ID,
        seq: first?.seq ?? -1,
        text: first?.text ?? "",
      },
    ]);
    expect(textReads).toBe(1);
    expect(astReads).toBe(1);
  });

  test("reads the payloads concurrently, up to the limit", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inFlight = 0;
    let peak = 0;
    const pending: CorpusPayloadSource = {
      readText: async (key, owner) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await gate;
        inFlight -= 1;
        return await source.readText(key, owner);
      },
      readAst: async (key, owner) => await source.readAst(key, owner),
    };
    const documentIds = ["d1", "d2", "d3"];

    const results = readCorpusPassages({
      requests: documentIds.map((documentId) => ({
        documentId,
        anchorId: chunks.at(0)?.anchorId ?? "",
      })),
      pointers: documentIds.map((documentId) => ({
        documentId,
        owner: caseLawPayloadOwnerFromSelection({
          decisionId: documentId,
          generation: "fixture",
        }),
        textS3Key: TEXT_KEY,
        astS3Key: AST_KEY,
      })),
      source: pending,
      concurrency: 2,
    });
    // Let every read the pool starts reach the gate.
    await flushMicrotasks();
    release();
    await results;

    expect(peak).toBe(2);
  });

  test("reports a hit that carries no anchor", async () => {
    const results = await readCorpusPassages({
      requests: [{ documentId: DECISION_ID, anchorId: null }],
      pointers,
      source,
    });

    expect(results).toEqual([
      { status: "unanchored", documentId: DECISION_ID },
    ]);
  });

  test("asks the denial table only about the payloads it will read", async () => {
    // Hydrating every pointer made an unanchored-only request depend on a
    // query it has no use for: the call failed although no corpus payload
    // was needed, and it primed addresses no read would reach.
    const asked: string[][] = [];
    const packed = [
      { documentId: DECISION_ID, textS3Key: PACKED_KEY, astS3Key: null },
      { documentId: "d2", textS3Key: PACKED_KEY, astS3Key: null },
    ];

    const results = await readCorpusPassages({
      requests: [{ documentId: DECISION_ID, anchorId: null }],
      pointers: packed.map((pointer) => ({
        ...pointer,
        owner: caseLawPayloadOwnerFromSelection({
          decisionId: pointer.documentId,
          generation: "fixture",
        }),
      })),
      readTombstones: async (locations) => {
        asked.push([...locations]);
        return await Promise.reject(new Error("the denial table is down"));
      },
    });

    expect(results).toEqual([
      { status: "unanchored", documentId: DECISION_ID },
    ]);
    expect(asked).toEqual([]);
  });

  test("reports a document with no payload pointer", async () => {
    const results = await readCorpusPassages({
      requests: [{ documentId: "missing", anchorId: "p0-anchor" }],
      pointers,
      source,
    });

    expect(results).toEqual([{ status: "no_payload", documentId: "missing" }]);
  });

  test("reports an anchor the document does not hold", async () => {
    const results = await readCorpusPassages({
      requests: [{ documentId: DECISION_ID, anchorId: "p9-anchor" }],
      pointers,
      source,
    });

    expect(results).toEqual([
      {
        status: "anchor_not_found",
        documentId: DECISION_ID,
        anchorId: "p9-anchor",
      },
    ]);
  });
});

test("every projected and legacy anchor opens across stale caches", async () => {
  const values = fc.constantFrom("", " ", "12", "1 2", "Reasons ".repeat(160));
  await assertProperty(
    "every projected and legacy anchor opens across stale caches",
    fc.property(
      fc.array(fc.tuple(values, values, fc.boolean()), { maxLength: 12 }),
      (rows) => {
        const blocks = rows.map(([plainText, inline, empty], i) => ({
          ...paragraph(i, inline),
          plainText,
          inlines: empty ? [] : [{ type: "text", text: inline } as const],
        }));
        const payload = { ast: astOf(blocks), text: fallbackText };
        const current = caseLawIndexText(payload).chunks;
        const previous = chunkDocument({ ast: payload.ast, fallbackText });
        const visible = rows
          .map(([, text, empty]) => (empty ? "" : text.trim()))
          .filter(Boolean);
        expect(current.map((c) => c.text).join("\n\n")).toBe(
          visible.join("\n\n") || fallbackText,
        );
        for (const chunk of [...current, ...previous]) {
          const { anchorId } = chunk;
          if (anchorId === null) {
            continue;
          }
          const { text, seq } =
            current.find((c) => c.anchorId === anchorId) ?? chunk;
          expect(selectCorpusPassage({ ...payload, anchorId })).toEqual({
            status: "found",
            text,
            seq,
          });
        }
      },
    ),
  );
});
