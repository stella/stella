import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Block, DecisionDocumentAst } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import { absentDecisionTextFields, TEXT_ABSENCE_REASON } from "./decision-text";
import { EMPTY_AST, toPlainTextIngestionResult } from "./ingestion-types";
import { normalizePlainTextInput } from "./plain-text";
import { plainTextIngestionResult } from "./plain-text-assembly";

const NON_BREAKING_CODE = String.fromCodePoint(0x1e);
const OPTIONAL_CODE = String.fromCodePoint(0x1f);
const NON_BREAKING_HYPHEN = String.fromCodePoint(0x20_11);

const FIRST_C0 = 0;
const LAST_C0 = 0x1f;
const KEPT_CONTROLS = new Set([0x09, 0x0a, 0x0d]);
/** The C0 controls the boundary refuses, Word's two hyphen codes aside. */
const REFUSED_CONTROLS = Array.from(
  { length: LAST_C0 - FIRST_C0 + 1 },
  (_, code) => code + FIRST_C0,
).filter((code) => !KEPT_CONTROLS.has(code) && code !== 0x1e && code !== 0x1f);

/**
 * Text that holds no control the boundary refuses and no markup, entity or
 * RTF syntax another layer of the boundary reads.
 */
const prose = fc.string({ unit: "binary", maxLength: 24 }).map((text) =>
  Array.from(text)
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return (
        (code > LAST_C0 || KEPT_CONTROLS.has(code)) && !"&<\\{}".includes(char)
      );
    })
    .join(""),
);

type Piece =
  | { type: "prose"; text: string }
  | { type: "non-breaking"; spelled: string }
  | { type: "optional"; spelled: string };

const piece: fc.Arbitrary<Piece> = fc.oneof(
  prose.map((text) => ({ type: "prose" as const, text })),
  fc
    .constantFrom(NON_BREAKING_CODE, "&#30;", "&#x1e;")
    .map((spelled) => ({ type: "non-breaking" as const, spelled })),
  fc
    .constantFrom(OPTIONAL_CODE, "&#31;", "&#x1F;")
    .map((spelled) => ({ type: "optional" as const, spelled })),
);

/** The pieces as published, and as they read: the hyphen, and nothing. */
const texts = (pieces: readonly Piece[]) => ({
  published: pieces
    .map((part) => (part.type === "prose" ? part.text : part.spelled))
    .join(""),
  read: pieces
    .map((part) => {
      switch (part.type) {
        case "prose":
          return part.text;
        case "non-breaking":
          return NON_BREAKING_HYPHEN;
        case "optional":
          return "";
        default:
          return part satisfies never;
      }
    })
    .join(""),
});

/** The pieces with Word's raw codes only: the body and the AST hold no entities. */
const rawPiece: fc.Arbitrary<Piece> = fc.oneof(
  prose.map((text) => ({ type: "prose" as const, text })),
  fc.constant({ type: "non-breaking" as const, spelled: NON_BREAKING_CODE }),
  fc.constant({ type: "optional" as const, spelled: OPTIONAL_CODE }),
);

const count = (text: string, char: string) => text.split(char).length - 1;

const hasWordHyphenCode = (text: string) =>
  text.includes(NON_BREAKING_CODE) || text.includes(OPTIONAL_CODE);

const paragraph = (text: string, ordinal: number): Block => ({
  id: `b${String(ordinal)}`,
  anchorId: `p-${String(ordinal)}`,
  type: "paragraph",
  inlines: [{ type: "bold", children: [{ type: "text", text }] }],
  plainText: text,
});

const ast = (blocks: Block[]): DecisionDocumentAst => ({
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

describe("Word's hyphen codes at the plain-text boundary", () => {
  test("plain text reads Word's hyphen codes, raw or as entities, and nothing else changes", async () => {
    await assertProperty(
      "plain text reads Word's hyphen codes, raw or as entities, and nothing else changes",
      fc.property(fc.array(piece, { maxLength: 12 }), (pieces) => {
        const { published, read } = texts(pieces);
        const result = normalizePlainTextInput(published);
        const expected = normalizePlainTextInput(read);
        expect(result.isOk()).toBe(true);
        expect(expected.isOk()).toBe(true);
        if (result.isErr() || expected.isErr()) {
          return;
        }
        expect(result.value).toBe(expected.value);
        expect(hasWordHyphenCode(result.value)).toBe(false);
        expect(count(result.value, NON_BREAKING_HYPHEN)).toBe(
          count(read, NON_BREAKING_HYPHEN),
        );
        expect(normalizePlainTextInput(result.value).unwrap()).toBe(
          result.value,
        );
      }),
    );
  });

  test("plain text still refuses every other control, raw or as an entity", async () => {
    await assertProperty(
      "plain text still refuses every other control, raw or as an entity",
      fc.property(
        fc.array(piece, { maxLength: 8 }),
        fc.nat(),
        fc.constantFrom(...REFUSED_CONTROLS),
        fc.boolean(),
        (pieces, at, code, asEntity) => {
          // The HTML decoder reads `&#0;` as U+FFFD, so the raw NUL only.
          const control =
            asEntity && code !== 0
              ? `&#${String(code)};`
              : String.fromCodePoint(code);
          const parts = texts(pieces).published;
          const index = at % (parts.length + 1);
          const result = normalizePlainTextInput(
            `${parts.slice(0, index)}${control}${parts.slice(index)}`,
          );
          expect(result.isErr()).toBe(true);
          if (result.isErr()) {
            expect(result.error.reason).toBe("control-character");
          }
        },
      ),
    );
  });

  test("a decision's body, AST and metadata read Word's hyphen codes at the ingestion boundary", async () => {
    await assertProperty(
      "a decision's body, AST and metadata read Word's hyphen codes at the ingestion boundary",
      fc.property(
        fc.array(rawPiece, { maxLength: 12 }),
        fc.array(fc.array(rawPiece, { maxLength: 6 }), { maxLength: 4 }),
        fc.array(piece, { maxLength: 6 }),
        (body, paragraphs, title) => {
          const fulltext = texts(body);
          const blocks = paragraphs.map((pieces) => texts(pieces));
          const label = texts(title);
          const result = toPlainTextIngestionResult({
            ...rawDecision,
            fulltext: fulltext.published,
            documentAst: ast(
              blocks.map(({ published }, index) => paragraph(published, index)),
            ),
            metadata: { title: label.published },
          });
          expect(result.isOk()).toBe(true);
          if (result.isErr()) {
            return;
          }
          const decision = result.value;
          expect(decision.fulltext).toBe(fulltext.read);
          expect(decision.documentAst).toEqual(
            ast(blocks.map(({ read }, index) => paragraph(read, index))),
          );
          expect(Object.keys(decision.metadata)).toEqual(["title"]);
          const storedTitle: unknown = decision.metadata["title"];
          expect(storedTitle).toBe(
            normalizePlainTextInput(label.read).unwrap(),
          );
          expect(toPlainTextIngestionResult(decision).unwrap()).toEqual(
            decision,
          );
        },
      ),
    );
  });

  test("a decision whose body holds any other control is still refused", async () => {
    await assertProperty(
      "a decision whose body holds any other control is still refused",
      fc.property(
        fc.array(rawPiece, { maxLength: 8 }),
        fc.nat(),
        fc.constantFrom(...REFUSED_CONTROLS),
        fc.boolean(),
        (pieces, at, code, inAst) => {
          const parts = texts(pieces).published;
          const index = at % (parts.length + 1);
          const text = `${parts.slice(0, index)}${String.fromCodePoint(code)}${parts.slice(index)}`;
          const result = toPlainTextIngestionResult(
            inAst
              ? { ...rawDecision, documentAst: ast([paragraph(text, 0)]) }
              : { ...rawDecision, fulltext: text },
          );
          expect(result.isErr()).toBe(true);
          if (result.isErr()) {
            expect(result.error.reason).toBe("control-character");
          }
        },
      ),
    );
  });
});

describe("a reader's AST carrying Word's non-breaking hyphen code", () => {
  test("is stored with U+2011 in every text the decision carries", () => {
    const code = `není${NON_BREAKING_CODE}li`;
    const read = `není${NON_BREAKING_HYPHEN}li`;
    const blocks = (text: string): Block[] => [
      {
        id: "h0",
        anchorId: "h-0",
        type: "heading",
        level: 1,
        inlines: [{ type: "text", text }],
        plainText: text,
      },
      {
        id: "b0",
        anchorId: "p-0",
        type: "paragraph",
        inlines: [
          { type: "text", text: "Návrh, " },
          {
            type: "italic",
            children: [{ type: "text", text }],
          },
          { type: "page-anchor", label: text },
          {
            type: "citation",
            cite: text,
            pin: { raw: text, parts: [{ kind: "page", start: "5" }] },
            children: [{ type: "text", text }],
          },
        ],
        plainText: `Návrh, ${text}${text}`,
      },
      {
        id: "b1",
        anchorId: "t-1",
        type: "table",
        rows: [[{ inlines: [{ type: "text", text }], plainText: text }]],
        plainText: text,
      },
      {
        id: "b2",
        anchorId: "p-2",
        type: "paragraph",
        note: { type: "footnote", label: text },
        inlines: [{ type: "text", text }],
        plainText: text,
      },
      {
        id: "i3",
        anchorId: "i-3",
        type: "image",
        src: "asset:seal",
        alt: text,
        plainText: text,
      },
    ];
    const documentAst = (text: string): DecisionDocumentAst => ({
      ...ast(blocks(text)),
      metadata: { ...ast([]).metadata, caseNumber: text, keywords: [text] },
    });
    const sections = (text: string) => [
      { index: 0, type: "ruling" as const, title: text, text },
    ];
    const decision = plainTextIngestionResult({
      ...rawDecision,
      fulltext: `Návrh, ${code}`,
      documentAst: documentAst(code),
      sections: sections(code),
    });
    expect(decision.plainTextOutcome.type).toBe("accepted");
    expect(decision.fulltext).toBe(`Návrh, ${read}`);
    expect(decision.documentAst).toEqual(documentAst(read));
    expect(decision.sections).toEqual(sections(read));
  });

  test("a decision that holds no code crosses the boundary as the same AST", () => {
    const documentAst = ast([paragraph("Návrh se zamítá.", 0)]);
    const decision = toPlainTextIngestionResult({
      ...rawDecision,
      fulltext: "Návrh se zamítá.",
      documentAst,
    }).unwrap();
    expect(decision.documentAst).toBe(documentAst);
  });
});
