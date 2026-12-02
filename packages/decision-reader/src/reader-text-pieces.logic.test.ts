import { panic } from "better-result";
import { expect, test } from "bun:test";

import {
  DECISION_TEXT_FIELD,
  TEXT_ABSENCE_REASON,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import type { ReadDecisionTextFields } from "@stll/api-contract/case-law-text-field";
import { readerSelectionMatches } from "@stll/legal-ast/case-law-reader";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import {
  parseDocumentAst,
  PUBLISHER_SUMMARY_ROLES,
} from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import {
  decisionBodyContent,
  decisionBodyWithFulltext,
  decisionDrawnBlocks,
  decisionReaderTextPieces,
  escapedPublisherIdentity,
  isReservedDecisionIdentity,
} from "./reader-text-pieces.logic";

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

const caseNumberType = DECISION_IDENTIFIER_TYPES.CASE_NUMBER;

test("publisher summaries remain top matter without claiming a judgment body", () => {
  for (const roles of [
    ...PUBLISHER_SUMMARY_ROLES.map((role) => [role]),
    PUBLISHER_SUMMARY_ROLES,
  ]) {
    const ast = summaryAst(roles);
    const projection = decisionBodyContent({
      ast,
      caseNumberType,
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
      caseNumberType,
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
      caseNumberType,
      fulltext: "Judgment body.",
      textFields,
    });
    expect(pieces.at(-1)).toEqual({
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
      caseNumberType,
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
    caseNumberType,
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

test("plaintext canonical identities are stable when unrelated host identities grow", () => {
  const ast = summaryAst(["headnotes", "summary"]);
  ast.blocks = ast.blocks.map((block, index) => ({
    ...block,
    id: index === 0 ? "fulltext:0" : "fulltext:0-2",
    anchorId: index === 0 ? "fulltext:0" : "fulltext:0-2",
  }));
  const input = {
    ast,
    caseNumberType,
    textFields,
    fulltext: "Different judgment.\n\nSecond judgment.",
  };
  const projection = decisionBodyContent(input);
  const drawn = decisionDrawnBlocks(projection);
  expect(drawn[0]?.anchorId).toBe(escapedPublisherIdentity("fulltext:0"));
  expect(drawn[1]).toEqual(ast.blocks[1]);
  expect(projection.fulltextBlocks.map(({ id }) => id)).toEqual([
    "fulltext:0",
    "fulltext:1",
  ]);
  for (const field of ["id", "anchorId"] as const) {
    expect(new Set(drawn.map((block) => block[field])).size).toBe(drawn.length);
  }
  const pieces = decisionReaderTextPieces({ ...input, documentAst: ast });
  const spans = ast.blocks.map((block) => ({
    anchorId: isReservedDecisionIdentity(block.anchorId)
      ? escapedPublisherIdentity(block.anchorId)
      : block.anchorId,
    startOffset: 0,
    endOffset: block.plainText.length,
    quote: block.plainText,
  }));
  expect(readerSelectionMatches(pieces, spans)).toBe(true);
  for (const span of spans) {
    expect(
      pieces.filter((piece) => piece.anchorId === span.anchorId),
    ).toHaveLength(1);
    expect(readerSelectionMatches(pieces, [span])).toBe(true);
  }
});

test("every rendered publisher field preserves selectors in each reader namespace", () => {
  const note = "Same sentence.";
  let fieldsChecked = 0;
  for (const field of Object.values(DECISION_TEXT_FIELD)) {
    const fields: ReadDecisionTextFields = {
      ...textFields,
      [field]: { type: TEXT_FIELD_TYPE.PRESENT, text: note },
    };
    const probe = decisionBodyContent({
      ast: null,
      caseNumberType,
      textFields: fields,
      fulltext: null,
    });
    const source = [
      probe.topMatter.legalSentence,
      probe.topMatter.abstract,
    ].find((item) => item?.type === "text");
    if (source?.type !== "text") {
      continue;
    }
    const first =
      source.blocks[0] ?? panic("Expected the field generator's first block");
    fieldsChecked += 1;
    const role =
      probe.topMatter.legalSentence?.type === "text" ? "summary" : "headnotes";
    for (const collision of ["both", "id", "anchor"] as const) {
      const ast = summaryAst([role]);
      ast.blocks = ast.blocks.map((block) => ({
        ...block,
        id: collision === "anchor" ? "publisher-host-id" : first.id,
        anchorId: collision === "id" ? "publisher-host-anchor" : first.anchorId,
        plainText: note,
        inlines: [{ type: "text", text: note }],
      }));
      const host = ast.blocks[0] ?? panic("Expected the publisher paragraph");
      const projection = decisionBodyContent({
        ast,
        caseNumberType,
        textFields: fields,
        fulltext: "Judgment.",
      });
      const again = decisionBodyWithFulltext(projection, "Another judgment.");
      expect(again.topMatter).toEqual(projection.topMatter);
      const generated = [
        projection.topMatter.legalSentence,
        projection.topMatter.abstract,
      ].find((item) => item?.type === "text");
      if (generated?.type !== "text") {
        panic("Lost the publisher field projection");
      }
      if (collision === "id") {
        expect(generated.blocks[0]?.anchorId).toBe(first.anchorId);
      }
      if (collision === "anchor") {
        expect(generated.blocks[0]?.id).toBe(first.id);
      }
      const pieces = decisionReaderTextPieces({
        documentAst: ast,
        caseNumberType,
        textFields: fields,
        fulltext: "Judgment.",
      });
      expect(new Set(pieces.map((piece) => piece.anchorId)).size).toBe(
        pieces.length,
      );
      expect(
        pieces.filter(
          (piece) =>
            piece.anchorId ===
              (isReservedDecisionIdentity(host.anchorId)
                ? escapedPublisherIdentity(host.anchorId)
                : host.anchorId) && piece.text === note,
        ),
      ).toHaveLength(1);
      expect(
        readerSelectionMatches(pieces, [
          {
            anchorId: isReservedDecisionIdentity(host.anchorId)
              ? escapedPublisherIdentity(host.anchorId)
              : host.anchorId,
            startOffset: 0,
            endOffset: note.length,
            quote: note,
          },
        ]),
      ).toBe(true);
      expect(pieces.filter((piece) => piece.text === note)).toHaveLength(2);
    }
  }
  expect(fieldsChecked).toBe(3);
});

test("canonical field selectors survive host growth and serialized second projection", () => {
  const ast = summaryAst(["headnotes"]);
  ast.blocks = ast.blocks.map((block) => ({
    ...block,
    id: "supplement-abstract:0",
    anchorId: "supplement-abstract:0",
    plainText: "Host.",
    inlines: [{ type: "text", text: "Host." }],
  }));
  const fields = {
    ...textFields,
    abstract: { type: TEXT_FIELD_TYPE.PRESENT, text: "Abstract." },
  } as const;
  const initial = decisionBodyContent({
    ast,
    caseNumberType,
    textFields: fields,
    fulltext: "Judgment.",
  });
  const grown = decisionBodyContent({
    ast: {
      ...ast,
      blocks: [
        ...ast.blocks,
        {
          ...(ast.blocks[0] ?? panic("Missing host")),
          id: "supplement-abstract:0-2",
          anchorId: "supplement-abstract:0-2",
        },
      ],
    },
    caseNumberType,
    textFields: fields,
    fulltext: "Judgment.",
  });
  const piecesOf = (documentAst: unknown) =>
    decisionReaderTextPieces({
      documentAst,
      caseNumberType,
      textFields: fields,
      fulltext: "Judgment.",
    });
  for (const body of [initial, grown]) {
    const pieces = piecesOf(body.ast);
    expect(
      pieces.filter((piece) => piece.anchorId === "supplement-abstract:0"),
    ).toEqual([{ anchorId: "supplement-abstract:0", text: "Abstract." }]);
    expect(
      readerSelectionMatches(pieces, [
        {
          anchorId: "supplement-abstract:0",
          startOffset: 0,
          endOffset: 9,
          quote: "Abstract.",
        },
      ]),
    ).toBe(true);
    expect(
      readerSelectionMatches(pieces, [
        {
          anchorId: "supplement-abstract:0",
          startOffset: 0,
          endOffset: 5,
          quote: "Host.",
        },
      ]),
    ).toBe(false);
    const second = decisionBodyContent({
      ast: parseDocumentAst(JSON.stringify(body.ast)),
      caseNumberType,
      textFields: fields,
      fulltext: "Judgment.",
    });
    expect(second.ast).toEqual(body.ast);
    expect(piecesOf(second.ast)).toEqual(pieces);
    expect(decisionBodyWithFulltext(body, "Judgment.").ast).toEqual(body.ast);
  }
  expect(initial.ast?.blocks[0]?.anchorId).toBe(grown.ast?.blocks[0]?.anchorId);
  expect(escapedPublisherIdentity("fulltext:0")).toBe(
    "publisher-identity:00006600007500006c00006c00007400006500007800007400003a000030",
  );
});

test("a deterministic escape collision refuses supplementation instead of choosing another owner", () => {
  const ast = summaryAst(["headnotes", "summary"]);
  ast.blocks = ast.blocks.map((block, index) => ({
    ...block,
    id: index === 0 ? "fulltext:0" : escapedPublisherIdentity("fulltext:0"),
    anchorId:
      index === 0 ? "fulltext:0" : escapedPublisherIdentity("fulltext:0"),
  }));
  const body = decisionBodyContent({
    ast,
    caseNumberType,
    textFields,
    fulltext: "Judgment.",
  });
  expect(body.identityProjection).toEqual({
    type: "refused",
    reason: "identityCollision",
  });
  expect(body.content).toEqual({ type: "absent" });
  expect(body.visibleBlocks).toEqual([]);
  expect(body.fulltextBlocks).toEqual([]);
  expect(
    decisionBodyContent({
      ast: parseDocumentAst(JSON.stringify(body.ast)),
      caseNumberType,
      textFields,
      fulltext: "Judgment.",
    }),
  ).toEqual(body);
});
