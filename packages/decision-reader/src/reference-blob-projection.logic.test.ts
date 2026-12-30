import { panic } from "better-result";
import { expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import * as caseLawReader from "@stll/legal-ast/case-law-reader";
import { isCaseNumberLine } from "@stll/legal-ast/case-number-line";
import type {
  Block,
  DocumentAst,
  ParagraphBlock,
} from "@stll/legal-ast/document-ast";
import {
  parseDocumentAst,
  tableCellPieceId,
} from "@stll/legal-ast/document-ast";
import {
  REFERENCE_BLOB_LIMITS,
  ReferenceCoordinateError as ContractCoordinateError,
} from "@stll/legal-atlas/reference-blob";
import { assertProperty } from "@stll/property-testing";
import { normalizeUnicode } from "@stll/text-normalize";

import packageManifest from "../package.json";
import * as readerTextPieces from "./reader-text-pieces.logic";
import { decisionReaderTextPieces } from "./reader-text-pieces.logic";
import {
  projectDecisionReferenceCoordinates,
  ReferenceCoordinateError as AdapterCoordinateError,
} from "./reference-blob-coordinates.logic";
import type { ReferenceReaderInput } from "./reference-blob-projection.logic";
import {
  admitReferenceReaderInput,
  projectReferenceReaderPieces,
  ReferenceCoordinateError as ProjectionCoordinateError,
  referenceReaderPieceReservationForTest,
} from "./reference-blob-projection.logic";

const piecesOf = (input: unknown) =>
  projectReferenceReaderPieces(input).unwrap();

const paragraph = (
  id: string,
  text: string,
  role?: ParagraphBlock["role"],
): ParagraphBlock => ({
  id,
  anchorId: `anchor-${id}`,
  type: "paragraph",
  inlines: [{ type: "text", text }],
  plainText: text,
  ...(role === undefined ? {} : { role }),
});
const absent = { type: "absent", reason: "not_published" } as const;
const readerDecision = (blocks: Block[]): ReferenceReaderInput => {
  const documentAst = {
    version: 1,
    source: {
      system: "cz-nsoud",
      documentId: "30-cdo-161-2024",
      webUrl: "https://court.example/decision",
      printUrl: "",
    },
    metadata: {
      caseNumber: null,
      court: null,
      decisionDate: null,
      decisionType: null,
      ecli: null,
      keywords: [],
      statutes: [],
    },
    blocks,
  } satisfies DocumentAst;
  // The reader accepts late head matter through its persisted, any-order boundary.
  const parsed = parseDocumentAst(documentAst);
  expect(parsed).not.toBeNull();
  expect(parsed?.blocks.map((block) => block.id)).toEqual(
    blocks.map((block) => block.id),
  );
  return {
    caseNumberType: "case-number",
    documentAst,
    fulltext: null,
    textFields: {
      abstract: absent,
      headnote: absent,
      legalSentence: absent,
      summary: absent,
    },
  };
};

test("reference coordinates order leading publisher sections and keep late ones in place", () => {
  const body = paragraph("body", "Soud návrh odmítl.");
  const headnote = paragraph("headnote", "Právní věta soudu.", "headnotes");
  const abstract = paragraph("abstract", "Shrnutí rozhodnutí.", "summary");
  for (const blocks of [
    [body, headnote, abstract],
    [body, abstract, headnote],
    [headnote, body, abstract],
    [headnote, abstract, body],
    [abstract, body, headnote],
    [abstract, headnote, body],
  ]) {
    const decision = readerDecision(blocks);
    const pieces = piecesOf(decision);
    expect(
      pieces.map(({ field, anchorId, blockId }) => ({
        field,
        anchorId,
        blockId,
      })),
    ).toEqual(
      [
        ...[headnote, abstract].filter(
          (block) => blocks.indexOf(block) < blocks.indexOf(body),
        ),
        ...blocks.slice(blocks.indexOf(body)),
      ].map(({ anchorId, id }) => ({ field: "body", anchorId, blockId: id })),
    );
    const reader = decisionReaderTextPieces(decision);
    expect(
      new Map(pieces.map(({ anchorId, kind }) => [anchorId, kind])),
    ).toEqual(new Map(reader.map(({ anchorId, kind }) => [anchorId, kind])));
    expect(reader.map((piece) => piece.anchorId)).toEqual(
      blocks.map((block) => block.anchorId),
    );
  }
});

test("a late syllabus suppresses only the abstract field and stays after the body", () => {
  const decision = readerDecision([
    paragraph("body", "Soud návrh odmítl."),
    paragraph("abstract", "Shrnutí rozhodnutí.", "syllabus"),
  ]);
  const metadataAbstract = "Pole ustupuje označenému odstavci.";
  decision.textFields = {
    ...decision.textFields,
    legalSentence: { type: "present", text: "Právní věta soudu." },
    abstract: { type: "present", text: metadataAbstract },
  };
  const pieces = piecesOf(decision);
  expect(pieces.map(({ field, anchorId }) => [field, anchorId])).toEqual([
    ["supplement-legal-sentence", "supplement-legal-sentence:0"],
    ["body", "anchor-body"],
    ["body", "anchor-abstract"],
  ]);
  expect(pieces.map((piece) => piece.text)).not.toContain(metadataAbstract);
});

test("fulltext fallback and legal-sentence-only decisions retain the reader's anchored pieces", () => {
  for (const fulltext of [null, "  Výrok soudu.\n\nOdůvodnění zůstává.  "]) {
    const decision = readerDecision([]);
    decision.documentAst = null;
    decision.fulltext = fulltext;
    decision.textFields = {
      ...decision.textFields,
      legalSentence: {
        type: "present",
        text: "  Právní věta soudu.\n\nDalší právní závěr. ",
      },
    };
    const pieces = piecesOf(decision);
    expect(
      pieces
        .slice(0, 2)
        .map(({ field, sourceStart, text }) => ({ field, sourceStart, text })),
    ).toEqual([
      {
        field: "supplement-legal-sentence",
        sourceStart: 2,
        text: "Právní věta soudu.",
      },
      {
        field: "supplement-legal-sentence",
        sourceStart: 22,
        text: "Další právní závěr.",
      },
    ]);
    expect(
      pieces
        .slice(2)
        .map(({ field, anchorId, text }) => ({ field, anchorId, text })),
    ).toEqual(
      fulltext === null
        ? []
        : [
            { field: "body", anchorId: "fulltext:0", text: "  Výrok soudu." },
            {
              field: "body",
              anchorId: "fulltext:1",
              text: "Odůvodnění zůstává.  ",
            },
          ],
    );
  }
  const onlyHeadnote = piecesOf(
    readerDecision([paragraph("headnote", "Právní věta soudu.", "headnotes")]),
  );
  expect(onlyHeadnote.map((piece) => piece.anchorId)).toEqual([
    "anchor-headnote",
  ]);
});

test("piece text preserves raw inline UTF-16 and table coordinates use the table block id", () => {
  const raw = "🔎 c\u030c. 89/2012\u00a0Sb.";
  expect(normalizeUnicode(raw, "NFC")).not.toBe(raw);
  const block = paragraph("body", raw);
  block.plainText = "Vyhledávací kopie se nepoužije.";
  const table = {
    id: "table-block",
    anchorId: "table-anchor",
    type: "table",
    rows: [
      [
        {
          inlines: [{ type: "text", text: raw }],
          plainText: "Vyhledávací kopie buňky.",
        },
      ],
    ],
    plainText: "Vyhledávací kopie tabulky.",
  } satisfies DocumentAst["blocks"][number];
  const pieces = piecesOf(readerDecision([block, table]));
  expect(pieces).toEqual([
    {
      kind: "body",
      field: "body",
      anchorId: "anchor-body",
      blockId: "body",
      type: "paragraph",
      text: raw,
    },
    {
      kind: "body",
      field: "body",
      anchorId: tableCellPieceId({
        blockId: table.id,
        rowIndex: 0,
        columnIndex: 0,
      }),
      blockId: table.id,
      type: "table-cell",
      text: raw,
    },
  ]);
  for (const piece of pieces) {
    expect(piece.text.slice(3, 5)).toBe("c\u030c");
  }
});

test("metadata supplements carry their own namespace when no AST source wins", () => {
  const cases = [
    { field: "legalSentence", namespace: "supplement-legal-sentence" },
    { field: "summary", namespace: "supplement-summary" },
    { field: "abstract", namespace: "supplement-abstract" },
  ] as const;
  for (const { field, namespace } of cases) {
    const decision = readerDecision([]);
    decision.textFields = {
      ...decision.textFields,
      [field]: { type: "present", text: "Právní závěr soudu." },
    };
    const pieces = piecesOf(decision);
    expect(
      pieces.map(({ field: pieceField, anchorId, text }) => ({
        field: pieceField,
        anchorId,
        text,
      })),
    ).toEqual([
      {
        field: namespace,
        anchorId: `${namespace}:0`,
        text: "Právní závěr soudu.",
      },
    ]);
  }
});

test("direct and adapter projection refuse excessive fallback paragraphs before owner materialization", () => {
  const decision = readerDecision([]);
  decision.documentAst = null;
  decision.fulltext = "x\n\n".repeat(REFERENCE_BLOB_LIMITS.pieces);
  const fallback = spyOn(caseLawReader, "buildFulltextParagraphBlocks");
  const normalization = spyOn(caseLawReader, "parseCaseLawDecisionAst");
  try {
    const probe = { ...decision, fulltext: "x\n\nx" };
    expect(projectReferenceReaderPieces(probe).unwrap()).toHaveLength(2);
    expect(
      projectDecisionReferenceCoordinates({
        decision: probe,
        decisionDate: null,
      }).unwrap().pieces,
    ).toHaveLength(2);
    expect(fallback).toHaveBeenCalledTimes(2);
    expect(normalization).toHaveBeenCalledTimes(1);
    fallback.mockClear();
    normalization.mockClear();
    const direct = projectReferenceReaderPieces(decision);
    expect(direct.isErr() ? direct.error.reason : null).toBe("oversized");
    const caller = projectDecisionReferenceCoordinates({
      decision,
      decisionDate: null,
    });
    expect(caller.isErr() ? caller.error.reason : null).toBe("oversized");
    expect(fallback).toHaveBeenCalledTimes(0);
    expect(normalization).toHaveBeenCalledTimes(0);
  } finally {
    fallback.mockRestore();
    normalization.mockRestore();
  }
});

test("fallback admission matches blank-line run splitting including trailing empty paragraphs", () => {
  const decision = readerDecision([]);
  decision.documentAst = null;
  decision.fulltext = "x\n\n".repeat(REFERENCE_BLOB_LIMITS.pieces - 1);
  const direct = projectReferenceReaderPieces(decision).unwrap();
  const caller = projectDecisionReferenceCoordinates({
    decision,
    decisionDate: null,
  }).unwrap();
  expect(direct).toHaveLength(REFERENCE_BLOB_LIMITS.pieces);
  expect(caller.pieces).toHaveLength(REFERENCE_BLOB_LIMITS.pieces);
  expect(direct.at(-1)?.text).toBe("");
  expect(direct.slice(0, -1).every((piece) => piece.text === "x")).toBe(true);
});

test("structured block and table-cell counts are refused before parser or normalizer allocation", () => {
  const decision = readerDecision([]);
  const rawCases = [
    {
      blocks: Array.from({ length: REFERENCE_BLOB_LIMITS.pieces + 1 }, () => ({
        type: "paragraph",
        inlines: [],
        plainText: "",
      })),
    },
    {
      blocks: [
        {
          type: "table",
          rows: [
            Array.from({ length: REFERENCE_BLOB_LIMITS.pieces + 1 }, () => ({
              inlines: [],
              plainText: "",
            })),
          ],
        },
      ],
    },
  ];
  const normalization = spyOn(caseLawReader, "parseCaseLawDecisionAst");
  try {
    const probe = readerDecision([paragraph("body", "Soud návrh odmítl.")]);
    expect(
      projectDecisionReferenceCoordinates({
        decision: probe,
        decisionDate: null,
      }).isOk(),
    ).toBe(true);
    expect(normalization).toHaveBeenCalledTimes(1);
    normalization.mockClear();
    for (const documentAst of rawCases) {
      decision.documentAst = documentAst;
      const direct = projectReferenceReaderPieces(decision);
      expect(direct.isErr() ? direct.error.reason : null).toBe("oversized");
      const caller = projectDecisionReferenceCoordinates({
        decision,
        decisionDate: null,
      });
      expect(caller.isErr() ? caller.error.reason : null).toBe("oversized");
    }
    expect(normalization).toHaveBeenCalledTimes(0);
  } finally {
    normalization.mockRestore();
  }
});

test("serialized AST admission bounds native parsing while retaining ordinary serialized input", () => {
  const decision = readerDecision([paragraph("body", "Soud návrh odmítl.")]);
  const valid = JSON.stringify(decision.documentAst);
  decision.documentAst = valid;
  expect(
    projectReferenceReaderPieces(decision)
      .unwrap()
      .map((piece) => piece.text),
  ).toEqual(["Soud návrh odmítl."]);
  decision.documentAst = `{"blocks":[${"{},".repeat(REFERENCE_BLOB_LIMITS.pieces)}{}]}`;
  const parsing = spyOn(JSON, "parse");
  try {
    const probe = { ...decision, documentAst: valid };
    expect(projectReferenceReaderPieces(probe).isOk()).toBe(true);
    expect(parsing).toHaveBeenCalledTimes(1);
    parsing.mockClear();
    const direct = projectReferenceReaderPieces(decision);
    expect(direct.isErr() ? direct.error.reason : null).toBe("oversized");
    const caller = projectDecisionReferenceCoordinates({
      decision,
      decisionDate: null,
    });
    expect(caller.isErr() ? caller.error.reason : null).toBe("oversized");
    expect(parsing).toHaveBeenCalledTimes(0);
  } finally {
    parsing.mockRestore();
  }
});

test("bounded malformed serialized AST retains owner fulltext and legal-only fallbacks", () => {
  const fallback = readerDecision([]);
  fallback.documentAst = "{";
  fallback.fulltext = "První odstavec.\n\nDruhý odstavec.";
  const legalOnly = readerDecision([]);
  legalOnly.documentAst = "{";
  legalOnly.textFields = {
    ...legalOnly.textFields,
    legalSentence: { type: "present", text: "Právní závěr soudu." },
  };
  for (const { decision, expected } of [
    {
      decision: fallback,
      expected: ["První odstavec.", "Druhý odstavec."],
    },
    { decision: legalOnly, expected: ["Právní závěr soudu."] },
  ]) {
    expect(
      projectReferenceReaderPieces(decision)
        .unwrap()
        .map((piece) => piece.text),
    ).toEqual(expected);
    expect(
      projectDecisionReferenceCoordinates({ decision, decisionDate: null })
        .unwrap()
        .pieces.map((piece) => piece.text),
    ).toEqual(expected);
  }
});

test("projection admission reads only own data fields before owner parsing", () => {
  const decision = readerDecision([paragraph("body", "Výrok soudu.")]);
  decision.fulltext = "Záložní text.";
  const parsed = parseDocumentAst(decision.documentAst);
  if (parsed === null) {
    panic("Missing fixture AST");
  }
  const inherited: unknown = Object.create(parsed);
  const hiddenInline = Object.defineProperty(
    { type: "text", text: "Skrytá vlastnost." },
    "text",
    { enumerable: false },
  );
  const hiddenAst = {
    ...parsed,
    blocks: [{ ...paragraph("hidden", "Text."), inlines: [hiddenInline] }],
  };
  let getterReads = 0;
  const accessor = Object.defineProperty({ ...decision }, "documentAst", {
    enumerable: true,
    get: () => {
      getterReads += 1;
      return parsed;
    },
  });
  for (const input of [
    accessor,
    { ...decision, documentAst: inherited },
    { ...decision, documentAst: hiddenAst },
  ]) {
    const direct = projectReferenceReaderPieces(input);
    expect(direct.isErr() ? direct.error.reason : null).toBe("invalid_fields");
    const caller = projectDecisionReferenceCoordinates({
      decision: input,
      decisionDate: null,
    });
    expect(caller.isErr() ? caller.error.reason : null).toBe("invalid_fields");
  }
  expect(getterReads).toBe(0);
});

test("fallback preflight preserves owner empty-edge and CRLF splitting semantics", () => {
  for (const fulltext of ["\n\nx\n\n", "x\n\n\n\nx", "x\r\n\r\nx"]) {
    const decision = readerDecision([]);
    decision.documentAst = null;
    decision.fulltext = fulltext;
    const expected = caseLawReader
      .buildFulltextParagraphBlocks(fulltext)
      .map((block) => block.plainText);
    expect(
      projectReferenceReaderPieces(decision)
        .unwrap()
        .map((piece) => piece.text),
    ).toEqual(expected);
    expect(
      projectDecisionReferenceCoordinates({ decision, decisionDate: null })
        .unwrap()
        .pieces.map((piece) => piece.text),
    ).toEqual(expected);
  }
});

test("publisher field segmentation is bounded before editorial block allocation", () => {
  const decision = readerDecision([]);
  decision.documentAst = null;
  decision.textFields = {
    ...decision.textFields,
    legalSentence: {
      type: "present",
      text: "x\n \n".repeat(REFERENCE_BLOB_LIMITS.pieces + 1),
    },
  };
  const direct = projectReferenceReaderPieces(decision);
  expect(direct.isErr() ? direct.error.reason : null).toBe("oversized");
  const caller = projectDecisionReferenceCoordinates({
    decision,
    decisionDate: null,
  });
  expect(caller.isErr() ? caller.error.reason : null).toBe("oversized");
});

test("serialized body and publisher pieces share admission before either is materialized", () => {
  const decision = readerDecision([
    paragraph("first", "První odstavec."),
    paragraph("second", "Druhý odstavec."),
  ]);
  decision.documentAst = JSON.stringify(decision.documentAst);
  decision.fulltext = null;
  const supplements = spyOn(readerTextPieces, "editorialSupplementBlocks");
  const anchors = spyOn(caseLawReader, "readerAnchorPiecesOf");
  const parsing = spyOn(JSON, "parse");
  try {
    const probe = {
      ...decision,
      textFields: {
        ...decision.textFields,
        legalSentence: { type: "present", text: "A." },
      },
    };
    expect(projectReferenceReaderPieces(probe).unwrap()).toHaveLength(3);
    expect(supplements).toHaveBeenCalledTimes(1);
    expect(anchors).toHaveBeenCalled();
    expect(parsing).toHaveBeenCalledTimes(1);
    supplements.mockClear();
    anchors.mockClear();
    parsing.mockClear();
    decision.textFields = {
      ...decision.textFields,
      legalSentence: {
        type: "present",
        text: "A.".repeat(REFERENCE_BLOB_LIMITS.pieces - 1),
      },
    };
    const direct = projectReferenceReaderPieces(decision);
    const adapter = projectDecisionReferenceCoordinates({
      decision,
      decisionDate: null,
    });
    expect(direct.isErr() ? direct.error.reason : null).toBe("oversized");
    expect(adapter.isErr() ? adapter.error.reason : null).toBe("oversized");
    expect(supplements).toHaveBeenCalledTimes(0);
    expect(anchors).toHaveBeenCalledTimes(0);
    expect(parsing).toHaveBeenCalledTimes(0);
  } finally {
    supplements.mockRestore();
    anchors.mockRestore();
    parsing.mockRestore();
  }
});

test("coordinate refusal exports share one contract constructor and failure tag", () => {
  expect(AdapterCoordinateError).toBe(ContractCoordinateError);
  expect(ProjectionCoordinateError).toBe(ContractCoordinateError);
  const error = new AdapterCoordinateError({
    message: "Reference coordinates unavailable: oversized",
    reason: "oversized",
  });
  expect(error._tag).toBe("ReferenceCoordinateError");
  expect(error).toBeInstanceOf(ContractCoordinateError);
});

// This oracle composes the unchanged reader owners, without calling the dark
// projection or its reservation counter. It measures selected output,
// including sources that win over competing publisher fields and fallback text.
const ownerProjectedPieceCount = (decision: ReferenceReaderInput): number => {
  const ast = parseDocumentAst(decision.documentAst);
  const { primary, visibleBlocks: visible } =
    caseLawReader.visibleDecisionParts(ast);
  const topMatter = readerTextPieces.decisionTopMatter({
    primary,
    textFields: decision.textFields,
  });
  const bodyCount = (blocks: readonly Block[]) =>
    blocks.reduce(
      (total, block) =>
        total + caseLawReader.readerAnchorPiecesOf(block).length,
      0,
    );
  let count = 0;
  for (const source of [topMatter.legalSentence, topMatter.abstract]) {
    if (source !== null) {
      count +=
        source.type === "blocks"
          ? bodyCount(source.blocks)
          : readerTextPieces.editorialSupplementBlocks(source.text).length;
    }
  }
  const body = bodyCount(
    visible.filter((block) => !topMatter.liftedBlockIds.has(block.id)),
  );
  return (
    count +
    body +
    (decision.fulltext && visible.every(isCaseNumberLine)
      ? bodyCount(caseLawReader.buildFulltextParagraphBlocks(decision.fulltext))
      : 0)
  );
};

const propertyTable = (rows: number, columns: number, id: string): Block => ({
  id,
  anchorId: `anchor-${id}`,
  type: "table",
  rows: Array.from({ length: rows }, () =>
    Array.from({ length: columns }, () => ({
      inlines: [{ type: "text", text: "§ 1" }],
      plainText: "§ 1",
    })),
  ),
  plainText: "Tabulka.",
});
const propertyField = (
  text: string,
): ReferenceReaderInput["textFields"]["legalSentence"] =>
  text === "" ? absent : { type: "present", text };
const checkOwnerAdmission = (decision: ReferenceReaderInput): boolean => {
  const actualCount = ownerProjectedPieceCount(decision);
  const reservation = referenceReaderPieceReservationForTest(decision).unwrap();
  expect(reservation).toBeGreaterThanOrEqual(actualCount);
  const admission = admitReferenceReaderInput(decision);
  if (admission.isErr()) {
    expect(admission.error.reason).toBe("oversized");
    return false;
  }
  expect(actualCount).toBeLessThanOrEqual(REFERENCE_BLOB_LIMITS.pieces);
  expect(projectReferenceReaderPieces(decision).unwrap()).toHaveLength(
    actualCount,
  );
  return true;
};

const propertyPublisherText = fc.constantFrom(
  "",
  "Závěr soudu.",
  "A.B.",
  "Oddíl právníNásledující věta.",
  "První.\n\nDruhá.",
);
const propertyReaderInput = fc
  .record({
    mode: fc.constantFrom("structured", "serialized", "fallback", "malformed"),
    blocks: fc.array(
      fc.record({
        kind: fc.constantFrom("body", "lifted", "docket", "table"),
        rows: fc.integer({ min: 0, max: 3 }),
        columns: fc.integer({ min: 0, max: 4 }),
      }),
      { maxLength: 5 },
    ),
    fulltext: fc.constantFrom(
      "",
      "První.\n\nDruhá.",
      "\n\nVýrok.\n\n",
      "První.\r\n\r\nDruhá.",
    ),
    legalSentence: propertyPublisherText,
    summary: propertyPublisherText,
    abstract: propertyPublisherText,
    headnote: propertyPublisherText,
  })
  .map((model) => {
    const blocks = model.blocks.map((block, index) => {
      if (block.kind === "table") {
        return propertyTable(block.rows, block.columns, `table-${index}`);
      }
      if (block.kind === "lifted") {
        return paragraph(`lifted-${index}`, "Právní věta.", "headnotes");
      }
      if (block.kind === "docket") {
        return paragraph(`docket-${index}`, "Spisová značka.", "case-number");
      }
      return paragraph(`body-${index}`, "Výrok soudu.");
    });
    const decision = readerDecision(blocks);
    decision.fulltext = model.fulltext;
    decision.textFields = {
      legalSentence: propertyField(model.legalSentence),
      summary: propertyField(model.summary),
      abstract: propertyField(model.abstract),
      headnote: propertyField(model.headnote),
    };
    if (model.mode === "serialized") {
      decision.documentAst = JSON.stringify(decision.documentAst);
    } else if (model.mode === "fallback") {
      decision.documentAst = null;
    } else if (model.mode === "malformed") {
      decision.documentAst = "{";
    }
    return decision;
  });

test("admitted generated reader inputs stay within the cap under the independent owner projection", async () => {
  await assertProperty(
    "admitted generated reader inputs stay within the cap under the independent owner projection",
    fc.property(propertyReaderInput, (decision) => {
      // All generated small controls must be admitted, preventing vacuous refusal.
      expect(checkOwnerAdmission(decision)).toBe(true);
    }),
    { numRuns: 80 },
  );
});

test("admission bounds near-cap table cells with competing metadata and fallback sources", async () => {
  const control = readerDecision([
    propertyTable(1, REFERENCE_BLOB_LIMITS.pieces, "boundary"),
  ]);
  expect(ownerProjectedPieceCount(control)).toBe(REFERENCE_BLOB_LIMITS.pieces);
  expect(checkOwnerAdmission(control)).toBe(true);
  const oversized = readerDecision([
    propertyTable(1, REFERENCE_BLOB_LIMITS.pieces + 1, "outside"),
  ]);
  expect(ownerProjectedPieceCount(oversized)).toBe(
    REFERENCE_BLOB_LIMITS.pieces + 1,
  );
  expect(checkOwnerAdmission(oversized)).toBe(false);
  await assertProperty(
    "admission bounds near-cap table cells with competing metadata and fallback sources",
    fc.property(
      fc.record({
        delta: fc.integer({ min: -2, max: 1 }),
        serialized: fc.boolean(),
        supplement: fc.constantFrom("", "A.", "A.B."),
        fallback: fc.constantFrom("", "Záložní text.\n\nDruhý odstavec."),
      }),
      (model) => {
        const decision = readerDecision([
          propertyTable(
            1,
            REFERENCE_BLOB_LIMITS.pieces + model.delta,
            "boundary",
          ),
        ]);
        decision.fulltext = model.fallback;
        decision.textFields = {
          ...decision.textFields,
          legalSentence: propertyField(model.supplement),
        };
        if (model.serialized) {
          decision.documentAst = JSON.stringify(decision.documentAst);
        }
        checkOwnerAdmission(decision);
      },
    ),
    { numRuns: 16 },
  );
});

test("a two-cell table reserves both pieces independently of the global cap", () => {
  const decision = readerDecision([propertyTable(1, 2, "two-cells")]);
  expect(ownerProjectedPieceCount(decision)).toBe(2);
  expect(referenceReaderPieceReservationForTest(decision).unwrap()).toBe(2);
  expect(checkOwnerAdmission(decision)).toBe(true);
});

test("normal admission preserves its result bytes and stops at the serialized piece cap", () => {
  const ordinary = readerDecision([propertyTable(1, 2, "ordinary")]);
  expect(JSON.stringify(admitReferenceReaderInput(ordinary).unwrap())).toBe(
    JSON.stringify(ordinary),
  );
  const large = readerDecision([
    propertyTable(1, REFERENCE_BLOB_LIMITS.pieces + 1, "large"),
  ]);
  const source = JSON.stringify(large.documentAst);
  large.documentAst = source;
  const characters = spyOn(String.prototype, "charAt");
  try {
    const admission = admitReferenceReaderInput(large);
    expect(admission.isErr()).toBe(true);
    if (admission.isErr()) {
      expect(
        JSON.stringify({
          tag: admission.error._tag,
          reason: admission.error.reason,
          message: admission.error.message,
        }),
      ).toBe(
        '{"tag":"ReferenceCoordinateError","reason":"oversized","message":"Reference coordinates unavailable: oversized"}',
      );
    }
    const lastRead = characters.mock.calls.at(-1)?.at(0);
    expect(lastRead).toBeDefined();
    expect(lastRead).toBeLessThan(source.length - 1);
    characters.mockClear();
    expect(
      referenceReaderPieceReservationForTest(large).unwrap(),
    ).toBeGreaterThan(ownerProjectedPieceCount(large));
    expect(
      characters.mock.calls.some((args) => args.at(0) === source.length - 1),
    ).toBe(true);
    // Observation is per-call; it must not turn off the following admission.
    expect(admitReferenceReaderInput(large).isErr()).toBe(true);
  } finally {
    characters.mockRestore();
  }
});

test("reservation observation is absent from package entry points", async () => {
  const api = await import("./reference-blob-coordinates.logic");
  expect(Object.hasOwn(api, "referenceReaderPieceReservationForTest")).toBe(
    false,
  );
  expect(packageManifest.exports["./reference-blob-coordinates.logic"]).toBe(
    "./src/reference-blob-coordinates.logic.ts",
  );
  expect(Object.values(packageManifest.exports)).not.toContain(
    "./src/reference-blob-projection.logic.ts",
  );
  expect(
    Object.keys(packageManifest.exports).some((key) => key.includes("*")),
  ).toBe(false);
});
