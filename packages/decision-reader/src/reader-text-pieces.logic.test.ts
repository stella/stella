import { panic } from "better-result";
import { expect, expectTypeOf, test } from "bun:test";

import {
  TEXT_ABSENCE_REASON,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import type { ReadDecisionTextFields } from "@stll/api-contract/case-law-text-field";
import { readerSelectionMatches } from "@stll/legal-ast/case-law-reader";
import { PUBLISHER_SUMMARY_ROLES } from "@stll/legal-ast/document-ast";
import type {
  DocumentAst,
  HeadingRole,
  ParagraphBlock,
  ParagraphRole,
  TableRole,
} from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER } from "@stll/legal-ast/inline";
import { createReaderTextQuoteLocator } from "@stll/legal-ast/reader-text-quote";

import {
  decisionBlockTextPieces,
  decisionBodyContent,
  decisionBodyWithFulltext,
  decisionDrawnBlocks,
  decisionReaderTextPieces,
  decisionSupplementDiagnostic,
  decisionTopMatter,
  renderedDecisionIdentities,
} from "./reader-text-pieces.logic";
import type { SECTION_BY_BLOCK_ROLE } from "./reader-text-pieces.logic";

const absent = {
  type: TEXT_FIELD_TYPE.ABSENT,
  reason: TEXT_ABSENCE_REASON.NOT_PUBLISHED,
} as const;
const textFields = {
  abstract: absent,
  headnote: absent,
  legalSentence: absent,
  summary: absent,
} satisfies ReadDecisionTextFields;

const summaryAst = (
  roles: readonly (typeof PUBLISHER_SUMMARY_ROLES)[number][],
): DocumentAst => ({
  version: 1,
  source: { system: "court", documentId: "1", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: "1 As 1/2026",
    court: "Nejvyšší správní soud",
    ecli: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: roles.map((role) => ({
    type: "paragraph",
    id: role,
    anchorId: role,
    role,
    plainText: "Publisher summary.",
    inlines: [{ type: "text", text: "Publisher summary." }],
  })),
});

test("publisher summaries remain top matter without claiming a judgment body", () => {
  for (const roles of [
    ...PUBLISHER_SUMMARY_ROLES.map((role) => [role]),
    PUBLISHER_SUMMARY_ROLES,
  ]) {
    const ast = summaryAst(roles);
    const projection = decisionBodyContent({
      ast,
      fulltext: null,
      textFields,
    });
    // These are valid, visible blocks: the guard must classify their role,
    // rather than pass because an empty fixture never reached the old branch.
    expect(projection.visibleBlocks.length).toBe(roles.length);
    expect(projection.topMatter.liftedBlockIds.size).toBe(roles.length);
    expect(projection.bodyBlocks).toEqual([]);
    expect(projection.content).toEqual({ type: "absent" });

    const fallback = decisionBodyContent({
      ast,
      fulltext: "Judgment body.",
      textFields,
    });
    expect(fallback.content).toEqual({
      type: "fulltext",
      text: "Judgment body.",
    });
    expect(fallback.topMatter).toEqual(projection.topMatter);
    expect(decisionDrawnBlocks(fallback).at(-1)?.anchorId).toBe("fulltext:0");
    expect(
      decisionDrawnBlocks(projection)
        .map((block) => block.anchorId)
        .toSorted(),
    ).toEqual([...roles].toSorted());
    const pieces = decisionReaderTextPieces({
      documentAst: ast,
      fulltext: "Judgment body.",
      textFields,
    });
    expect(pieces.at(-1)).toEqual({
      kind: "body",
      anchorId: "fulltext:0",
      text: "Judgment body.",
    });
    expect(pieces.some((piece) => piece.text === "Publisher summary.")).toBe(
      true,
    );

    const withBody = decisionBodyContent({
      ast: {
        ...ast,
        blocks: [
          ...ast.blocks,
          {
            type: "paragraph",
            id: "body",
            anchorId: "body",
            inlines: [{ type: "text", text: "Judgment body." }],
            plainText: "Judgment body.",
          },
        ],
      },
      fulltext: null,
      textFields,
    });
    expect(withBody.content).toEqual({ type: "ast" });
    expect(withBody.bodyBlocks.map((block) => block.id)).toEqual(["body"]);
  }
});

test("a field legal sentence survives without becoming the judgment body", () => {
  const projection = decisionBodyContent({
    ast: null,
    fulltext: "",
    textFields: {
      ...textFields,
      legalSentence: {
        type: TEXT_FIELD_TYPE.PRESENT,
        text: "Publisher legal sentence.",
      },
    },
  });
  expect(projection.content).toEqual({ type: "absent" });
  expect(projection.topMatter.legalSentence?.type).toBe("text");
});

test("reserved host identities withhold plaintext without changing any publisher block", () => {
  for (const reserved of [
    "fulltext:0",
    "supplement-abstract:0",
    "supplement-summary:0",
    "supplement-legal-sentence:0",
  ]) {
    const ast = summaryAst(["headnotes", "summary"]);
    ast.blocks = ast.blocks.map((block, index) =>
      index === 0 ? { ...block, id: reserved, anchorId: reserved } : block,
    );
    const body = decisionBodyContent({
      ast,
      textFields,
      fulltext: "Judgment.",
    });
    expect(body.ast).toBe(ast);
    expect(body.visibleBlocks).toEqual(ast.blocks);
    expect(body.content).toEqual({ type: "absent" });
    expect(body.supplementDiagnostic).toEqual({
      type: "withheld",
      reason: "reservedHostIdentity",
    });
    expect(body.fulltextBlocks).toEqual([]);
    expect(decisionBodyWithFulltext(body, "Another judgment.").ast).toBe(ast);
    expect(
      decisionReaderTextPieces({
        documentAst: ast,
        textFields,
        fulltext: "Judgment.",
      }),
    ).toEqual(
      ast.blocks.map(({ anchorId, plainText }, index) => ({
        kind: {
          fields:
            index === 0
              ? ["supplement-legal-sentence", "supplement-summary"]
              : ["supplement-abstract"],
        },
        anchorId,
        text: plainText,
      })),
    );
  }
});

test("preexisting field ambiguity remains exactly the same when a new body is withheld", () => {
  const ast = summaryAst(["headnotes"]);
  ast.blocks = ast.blocks.map((block) => ({
    ...block,
    id: "supplement-abstract:0",
    anchorId: "supplement-abstract:0",
  }));
  const fields = {
    ...textFields,
    abstract: { type: TEXT_FIELD_TYPE.PRESENT, text: "Abstract." },
  } as const;
  const input = { documentAst: ast, textFields: fields };
  expect(decisionReaderTextPieces({ ...input, fulltext: "Judgment." })).toEqual(
    decisionReaderTextPieces({ ...input, fulltext: null }),
  );
  expect(
    decisionReaderTextPieces({ ...input, fulltext: null }).filter(
      ({ anchorId }) => anchorId === "supplement-abstract:0",
    ),
  ).toHaveLength(2);
});

test("plaintext that starts with the printed case number shows it once", () => {
  const number = "1 As 1/2026";
  const ast = {
    ...summaryAst([]),
    blocks: [
      {
        anchorId: "number",
        id: "number",
        inlines: [{ type: "text" as const, text: number }],
        plainText: number,
        role: "case-number" as const,
        type: "paragraph" as const,
      },
    ],
  };
  const shown = (fulltext: string) =>
    decisionReaderTextPieces({ documentAst: ast, fulltext, textFields });
  expect(shown(`1 As  1/2026\n\nReasons.\n\n${number}\n\nCosts.`)).toEqual([
    { kind: "body", anchorId: "number", text: number },
    { kind: "body", anchorId: "fulltext:1", text: "Reasons." },
    // Printed again inside the text, it is the text's own.
    { kind: "body", anchorId: "fulltext:2", text: number },
    { kind: "body", anchorId: "fulltext:3", text: "Costs." },
  ]);
  // Another number at the start is the text's own too.
  expect(shown("2 As 2/2026\n\nReasons.").map(({ text }) => text)).toEqual([
    number,
    "2 As 2/2026",
    "Reasons.",
  ]);
});

test("the guard enumerates container and derived table anchors from the reader owner", () => {
  const table = {
    type: "table" as const,
    id: "table-source",
    anchorId: "table-container",
    plainText: "X",
    rows: [
      [{ plainText: "X", inlines: [{ type: "text" as const, text: "X" }] }],
    ],
  };
  const derived = renderedDecisionIdentities([table]);
  expect(derived.anchors).toEqual([
    "table-container",
    "table:table-source:0:0",
  ]);
  expect(
    decisionSupplementDiagnostic(
      [],
      [{ ...table, anchorId: "table:table-source:0:0" }],
    ),
  ).toEqual({ type: "withheld", reason: "identityCollision" });
  const paragraph = {
    type: "paragraph" as const,
    id: "addition",
    anchorId: "table:table-source:0:0",
    plainText: "X",
    inlines: [{ type: "text" as const, text: "X" }],
  };
  expect(decisionSupplementDiagnostic([table], [table, paragraph])).toEqual({
    type: "withheld",
    reason: "identityCollision",
  });
  expect(decisionSupplementDiagnostic([], [table, paragraph])).toEqual({
    type: "withheld",
    reason: "identityCollision",
  });
});

test("noncolliding additions keep canonical identities without persisted markers", () => {
  const ast = summaryAst(["headnotes"]);
  const body = decisionBodyContent({
    ast,
    textFields,
    fulltext: "Judgment.",
  });
  expect(body.supplementDiagnostic).toBeNull();
  expect(body.ast).toBe(ast);
  expect(body.fulltextBlocks[0]?.anchorId).toBe("fulltext:0");
  expect(decisionDrawnBlocks(body).map(({ id }) => id)).toEqual([
    "headnotes",
    "fulltext:0",
  ]);
  expect(
    readerSelectionMatches(
      decisionReaderTextPieces({
        documentAst: ast,
        textFields,
        fulltext: "Judgment.",
      }),
      [
        {
          anchorId: "headnotes",
          startOffset: 0,
          endOffset: 18,
          quote: "Publisher summary.",
        },
      ],
    ),
  ).toBe(true);
});

test("plaintext that only repeats the top matter never becomes the judgment body", () => {
  const projection = decisionBodyContent({
    ast: summaryAst(["headnotes"]),
    textFields,
    fulltext: null,
  });
  const repeated = decisionBodyWithFulltext(
    projection,
    "Publisher  summary.",
    true,
  );
  expect(repeated.content).toEqual({ type: "absent" });
  expect(repeated.supplementDiagnostic).toBeNull();
  const distinct = decisionBodyWithFulltext(
    projection,
    "Publisher summary.\n\nThe judgment text.",
    true,
  );
  expect(distinct.content.type).toBe("fulltext");
});

test("a printed case number is shown, and never stands for the judgment", () => {
  const printed = "č. j. 10 As 124/2025 – 45";
  const ast: DocumentAst = {
    ...summaryAst([]),
    blocks: [
      {
        type: "paragraph",
        id: "docket",
        anchorId: "docket",
        role: "case-number",
        plainText: printed,
        inlines: [{ type: "text", text: printed }],
      },
    ],
  };
  expect(
    decisionBodyContent({ ast, fulltext: null, textFields }),
  ).toMatchObject({ content: { type: "absent" } });
  const fulltext = "Judgment body.";
  const withText = decisionBodyContent({ ast, fulltext, textFields });
  expect(withText.content).toEqual({ type: "fulltext", text: fulltext });
  const drawn = decisionDrawnBlocks(withText).map(({ anchorId }) => anchorId);
  expect(drawn).toEqual(["docket", "fulltext:0"]);
  // A mark lands on every piece the page draws, in the same order.
  expect(
    decisionReaderTextPieces({ documentAst: ast, fulltext, textFields }).map(
      ({ anchorId }) => anchorId,
    ),
  ).toEqual(drawn);
});

test("a short publisher mark can follow its field into the matching section only", () => {
  for (const field of ["legalSentence", "summary", "abstract"] as const) {
    const source =
      decisionReaderTextPieces({
        documentAst: null,
        fulltext: null,
        textFields: {
          ...textFields,
          [field]: { type: "present", text: "Publisher summary." },
        },
      }).at(0) ?? panic("Missing publisher piece");
    for (const role of PUBLISHER_SUMMARY_ROLES) {
      const pieces = decisionReaderTextPieces({
        documentAst: summaryAst([role]),
        fulltext: null,
        textFields,
      });
      const mark = {
        blockAnchorId: source.anchorId,
        quote: source.text,
        startOffset: 0,
        endOffset: source.text.length,
        quotePrefix: "",
        quoteSuffix: "",
      };
      const matches =
        role === "headnotes" ? field !== "abstract" : field === "abstract";
      expect(createReaderTextQuoteLocator(pieces)(mark).status).toBe(
        matches ? "placed" : "orphaned",
      );
    }
  }
});

test("headnotes in a further edition stay in the body for publisher marks", () => {
  const pieces = decisionReaderTextPieces({
    documentAst: {
      ...summaryAst(["summary"]),
      furtherEditions: [
        {
          sourceRowId: "2",
          blocks: summaryAst(["headnotes"]).blocks.map((block) => ({
            ...block,
            plainText: "Dismissed",
            inlines: [{ type: "text", text: "Dismissed" }],
          })),
        },
      ],
    },
    fulltext: null,
    textFields,
  });
  expect(pieces).toContainEqual({
    anchorId: "headnotes",
    text: "Dismissed",
    kind: "body",
  });
  expect(
    createReaderTextQuoteLocator(pieces)({
      blockAnchorId: "supplement-legal-sentence:0",
      quote: "Dismissed",
      startOffset: 0,
      endOffset: 9,
      quotePrefix: "",
      quoteSuffix: "",
    }).status,
  ).toBe("orphaned");
});

test("every block role has an explicit placement decision", () => {
  expectTypeOf<keyof typeof SECTION_BY_BLOCK_ROLE>().toEqualTypeOf<
    HeadingRole | ParagraphRole | TableRole
  >();
});

const primaryPieces = (block: ParagraphBlock) =>
  decisionBlockTextPieces(
    block,
    decisionTopMatter({ primary: [block], textFields }),
  );

test("renumbered CourtListener paragraphs and native summaries remain document text", () => {
  for (const [role, quote] of [
    ["unknown", "I concur."],
    ["unknown", "Certiorari denied."],
    ["headnotes", "Dismissed"],
    ["summary", "Dismissed"],
    ["syllabus", "Dismissed"],
  ] as const) {
    const paragraph = {
      type: "paragraph",
      id: "p-2",
      anchorId: "p-2",
      role,
      plainText: quote,
      inlines: [{ type: "text", text: quote }],
    } satisfies ParagraphBlock;
    const mark = {
      blockAnchorId: "p-1",
      quote,
      startOffset: 0,
      endOffset: quote.length,
      quotePrefix: "",
      quoteSuffix: "",
    };
    for (const block of [
      paragraph,
      { ...paragraph, role: undefined, anchorId: "p-9" },
    ]) {
      expect(createReaderTextQuoteLocator(primaryPieces(block))(mark)).toEqual({
        status: "placed",
        blockAnchorId: block.anchorId,
        startOffset: 0,
        endOffset: quote.length,
      });
    }
    const note = primaryPieces({
      ...paragraph,
      note: { type: "footnote", label: "1" },
    });
    expect(
      createReaderTextQuoteLocator(note)({
        ...mark,
        blockAnchorId: "supplement-legal-sentence:0",
      }).status,
    ).toBe("orphaned");
  }
});

test("an unknown paragraph can supply the stored prefix of the following line", () => {
  const pieces = ["Appeal", "dismissed"].flatMap((text, index) =>
    primaryPieces({
      type: "paragraph",
      id: String(index),
      anchorId: String(index),
      role: index === 0 ? "unknown" : "holding",
      plainText: text,
      inlines: [{ type: "text", text }],
    }),
  );
  expect(
    createReaderTextQuoteLocator(pieces)({
      blockAnchorId: "old",
      quote: "dismissed",
      quotePrefix: "Appeal ",
      quoteSuffix: "",
      startOffset: 7,
      endOffset: 16,
    }),
  ).toMatchObject({ status: "placed", blockAnchorId: "1" });
});

for (const inline of [
  { type: "text", text: "  " },
  IMAGE_PLACEHOLDER,
] as const) {
  test(`wordless publisher paragraphs keep the field and the judgment: ${JSON.stringify(inline)}`, () => {
    for (const role of PUBLISHER_SUMMARY_ROLES) {
      const block = {
        type: "paragraph",
        id: role,
        anchorId: role,
        role,
        inlines: [inline],
        plainText: inline.text,
      } satisfies ParagraphBlock;
      const field = {
        type: TEXT_FIELD_TYPE.PRESENT,
        text: "Notice required.",
      } as const;
      const options = {
        ast: { ...summaryAst([]), blocks: [block] },
        textFields: { ...textFields, legalSentence: field, abstract: field },
        fulltext: "Judgment.",
      };
      const body = decisionBodyContent(options);
      expect(body.topMatter.sectionByBlock.size).toBe(0);
      expect(body.topMatter.legalSentence?.type).toBe("text");
      expect(body.topMatter.abstract?.type).toBe("text");
      expect(body.content.type).toBe("fulltext");
      expect(
        decisionDrawnBlocks(body).map(({ plainText }) => plainText),
      ).toEqual([inline.text, "Judgment."]);
      const court = decisionBodyContent({
        ...options,
        ast: { ...options.ast, blocks: [{ ...block, role: "argumentation" }] },
      });
      expect(court.content.type).toBe("ast");
      expect(
        decisionDrawnBlocks(court).map(({ plainText }) => plainText),
      ).toEqual([inline.text]);
      const edition = decisionBodyContent({
        ...options,
        ast: {
          ...summaryAst([]),
          furtherEditions: [{ sourceRowId: "2", blocks: [block] }],
        },
      });
      expect(edition.content.type).toBe("ast");
      expect(
        decisionDrawnBlocks(edition).map(({ plainText }) => plainText),
      ).toEqual([inline.text]);
    }
  });
}
