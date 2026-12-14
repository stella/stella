import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { entityResidueIn } from "@stll/case-law-parsers/entity-residue";
import type { Block, DecisionDocumentAst } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import { decodeBodyCharacterReferences } from "./body-character-references";
import { absentDecisionTextFields, TEXT_ABSENCE_REASON } from "./decision-text";
import { EMPTY_AST, toPlainTextIngestionResult } from "./ingestion-types";

/** Characters publishers spell as references, with every spelling of each. */
const SPELLED = [
  { read: "§", spellings: ["&sect;", "&#167;", "&#xA7;"] },
  { read: "×", spellings: ["&times;", "&#215;", "&#XD7;"] },
  { read: "½", spellings: ["&frac12;", "&#189;", "&#xbd;"] },
  { read: "č", spellings: ["&ccaron;", "&#269;"] },
  { read: " ", spellings: ["&nbsp;", "&#160;"] },
  { read: "&", spellings: ["&amp;", "&#38;"] },
  { read: "<", spellings: ["&lt;"] },
] as const;

/** Text with no reference syntax and no control the boundary refuses. */
const prose = fc.string({ maxLength: 16 }).map((text) =>
  Array.from(text)
    .filter((char) => (char.codePointAt(0) ?? 0) > 0x1f && char !== "&")
    .join(""),
);

type Piece = { published: string; read: string };

/** `spelling` with its ampersand encoded `depth` more times (`&amp;amp;sect;`). */
const encodedAt = (spelling: string, depth: number): string =>
  `&${"amp;".repeat(depth)}${spelling.slice(1)}`;

/** A reference encoded once more for each level of `depth`. */
const reference: fc.Arbitrary<Piece> = fc
  .tuple(fc.constantFrom(...SPELLED), fc.nat(), fc.integer({ min: 0, max: 3 }))
  .map(([{ read, spellings }, pick, depth]) => ({
    published: encodedAt(spellings[pick % spellings.length] ?? "", depth),
    read,
  }));

const piece: fc.Arbitrary<Piece> = fc.oneof(
  prose.map((text) => ({ published: text, read: text })),
  reference,
);

/**
 * Pieces apart by a space, so a reference read as `&` cannot join the prose
 * after it into a reference the publisher never wrote.
 */
const joined = (pieces: readonly Piece[]) => ({
  published: pieces.map(({ published }) => published).join(" "),
  read: pieces.map(({ read }) => read).join(" "),
});

const paragraph = (text: string, ordinal: number): Block => ({
  id: `b${String(ordinal)}`,
  anchorId: `p-${String(ordinal)}`,
  type: "paragraph",
  inlines: [{ type: "italic", children: [{ type: "text", text }] }],
  plainText: text,
});

const ast = (blocks: Block[], edition?: Block[]): DecisionDocumentAst => ({
  version: 1,
  source: { system: "", documentId: "", webUrl: "", printUrl: "" },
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
  ...(edition === undefined
    ? {}
    : { furtherEditions: [{ sourceRowId: "edition", blocks: edition }] }),
});

const rawDecision = {
  caseNumber: "1 C 1/2026",
  court: "Court",
  country: "CZE",
  language: "cs",
  metadata: {},
  textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  rawHash: "fixture",
  documentAst: EMPTY_AST,
};

describe("character references in a decision's body", () => {
  test("read as their characters at every encoding depth in every body text, and the result is a fixed point", () => {
    assertProperty(
      "read as their characters at every encoding depth in every body text, and the result is a fixed point",
      fc.property(
        fc.array(piece, { maxLength: 10 }),
        fc.array(fc.array(piece, { maxLength: 5 }), { maxLength: 3 }),
        fc.array(piece, { maxLength: 5 }),
        (body, paragraphs, section) => {
          const fulltext = joined(body);
          const blocks = paragraphs.map((pieces) => joined(pieces));
          const sectionText = joined(section);
          const result = toPlainTextIngestionResult({
            ...rawDecision,
            fulltext: fulltext.published,
            sections: [
              {
                index: 0,
                type: "argumentation",
                title: null,
                text: sectionText.published,
              },
            ],
            documentAst: ast(
              blocks.map(({ published }, index) => paragraph(published, index)),
              blocks.map(({ published }, index) => paragraph(published, index)),
            ),
          });
          expect(result.isOk()).toBe(true);
          if (result.isErr()) {
            return;
          }
          const decision = result.value;
          expect(decision.fulltext).toBe(fulltext.read);
          expect(decision.sections?.at(0)?.text).toBe(sectionText.read);
          const read = blocks.map(({ read: text }, index) =>
            paragraph(text, index),
          );
          expect(decision.documentAst).toEqual(ast(read, read));
          const stored = [
            decision.fulltext ?? "",
            ...(decision.sections ?? []).map(({ text }) => text),
            ...read.map(({ plainText }) => plainText),
          ];
          // A reference read as `&` or `<` may spell new reference syntax
          // only where the pieces themselves spelled it, which prose cannot.
          for (const text of stored) {
            expect(entityResidueIn(text)).toBeUndefined();
          }
          expect(toPlainTextIngestionResult(decision).unwrap()).toEqual(
            decision,
          );
        },
      ),
    );
  });

  test("a reference to a refused control stays printed and never refuses the decision", () => {
    assertProperty(
      "a reference to a refused control stays printed and never refuses the decision",
      fc.property(
        prose,
        fc
          .integer({ min: 1, max: 0x1d })
          .filter((code) => ![0x09, 0x0a, 0x0d].includes(code)),
        fc.integer({ min: 0, max: 2 }),
        (text, code, depth) => {
          const printed = `&#${String(code)};`;
          const published = `${text}${encodedAt(printed, depth)}`;
          const result = toPlainTextIngestionResult({
            ...rawDecision,
            fulltext: published,
          });
          expect(result.isOk()).toBe(true);
          if (result.isOk()) {
            expect(result.value.fulltext).toBe(`${text}${printed}`);
          }
        },
      ),
    );
  });

  test("text without a decodable reference is returned as it is", () => {
    for (const text of ["AT&T", "&unknown;", "&sect", "R&D; 5 & 6", ""]) {
      expect(decodeBodyCharacterReferences(text)).toBe(text);
    }
  });
});
