/**
 * Properties of the two plain-text projections.
 *
 * `plainTextOf` is the raw axis every search highlight, citation anchor
 * and annotation offset indexes; its docstring forbids normalizing,
 * trimming or collapsing anything, because one character of drift moves
 * every anchor after it. `projectPlainText` is the normalized axis that
 * feeds search and AI. Keeping them apart is a correctness property, not
 * a style choice, so it is generated rather than sampled.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertySeed } from "@stll/property-testing";

import { publishedSpacing } from "../../text-normalize/tests/published-spacing.js";
import { replacedBlockAnchorsOf } from "./anchor-redirects.js";
import { normalizeCaseLawDecisionAst } from "./case-law-normalize.js";
import type { ReporterCitationIdentifier } from "./decision-identifier.js";
import {
  APPARATUS_ROLES,
  CitationDocument,
  documentParts,
  hasReadableAst,
  isDocumentAst,
  normalizeEditionHyphens,
  omitDerivablePlainText,
  parseDocumentAst,
  plainTextOf,
  projectPlainText,
  withProjectedPlainText,
} from "./document-ast.js";
import type {
  Block,
  DocumentAst,
  HeadingLevel,
  TableCell,
} from "./document-ast.js";
import {
  flattenInlineText,
  hasInlineChildren,
  LEGISLATION_SERIES,
} from "./inline.js";
import type {
  Inline,
  InlineCitationPin,
  InlineCitationPinPart,
  InlineCitationTarget,
  InlineDecisionCitation,
  InlineLegislationTarget,
} from "./inline.js";
import { projectionDigest, projectionPieces } from "./projection-digest.js";
import { withStableBlockAnchors } from "./stable-block-anchors.js";

// Seeded in PR CI so a counterexample is reproducible from the log, and
// unseeded under the nightly sweep so it explores new inputs. See
// propertySeed in @stll/property-testing.

const NBSP = "\u00a0";

/** Letters mixed with every whitespace encoding a court document uses. */
const textContent = fc
  .array(
    fc.constantFrom("a", "b", "č", "0", "1", "⁹", " ", "  ", "\n", "\t", NBSP),
    {
      minLength: 1,
      maxLength: 5,
    },
  )
  .map((parts) => parts.join(""));

test("citation readers require a document view with explicit edition access", () => {
  const primaryBlocksHidden: "blocks" extends keyof CitationDocument
    ? never
    : true = true;
  const rawAstRejected: DocumentAst extends CitationDocument ? never : true =
    true;
  expect(primaryBlocksHidden).toBe(true);
  expect(rawAstRejected).toBe(true);
});

test("document transformations preserve every edition and transform its blocks", async () => {
  await assertProperty(
    "document transformations preserve every edition and transform its blocks",
    fc.property(
      fc.array(textContent, { minLength: 2, maxLength: 5 }),
      (texts) => {
        const editions = texts.map((text, index) => {
          const sourceRowId = String(index + 1);
          const headingText = "Odůvodnění";
          const sectionText = "I. Dosavadní průběh řízení";
          const bodyText = ` ${text}\u001eprávně `;
          const blocks: Block[] = [
            {
              id: `o${sourceRowId}-h1`,
              anchorId: `o${sourceRowId}-h1`,
              type: "heading",
              level: 2,
              inlines: [{ type: "text", text: headingText }],
              plainText: headingText,
            },
            {
              id: `o${sourceRowId}-p1`,
              anchorId: `o${sourceRowId}-p1`,
              type: "paragraph",
              inlines: [{ type: "text", text: sectionText }],
              plainText: sectionText,
            },
            {
              id: `o${sourceRowId}-p2`,
              anchorId: `o${sourceRowId}-p2`,
              type: "paragraph",
              inlines: [{ type: "text", text: bodyText }],
              plainText: bodyText,
            },
          ];
          return { sourceRowId, blocks };
        });
        const primary = editions.shift();
        if (primary === undefined) {
          return false;
        }
        const base = {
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
          blocks: primary.blocks,
        } satisfies DocumentAst;
        const multi = { ...base, furtherEditions: editions };
        const transformations = [
          normalizeCaseLawDecisionAst,
          withProjectedPlainText,
          withStableBlockAnchors,
          normalizeEditionHyphens,
          (ast: DocumentAst) =>
            parseDocumentAst(
              omitDerivablePlainText(withProjectedPlainText(ast)),
            ),
        ];
        for (const transform of transformations) {
          expect(transform(base)?.blocks).not.toEqual(base.blocks);
          const transformed = transform(multi);
          expect(transformed).not.toBeNull();
          if (transformed === null) {
            return false;
          }
          expect(documentParts(transformed)).toMatchObject({
            primary: transform(base)?.blocks,
            editions: editions.map(({ sourceRowId, blocks }) => ({
              sourceRowId,
              blocks: transform({ ...base, blocks })?.blocks,
            })),
          });
        }
        const standalone = [primary, ...editions].map(({ blocks }) => ({
          ...base,
          blocks,
        }));
        const [primaryWire, ...editionsWire] = standalone.map(
          omitDerivablePlainText,
        );
        expect(documentParts(omitDerivablePlainText(multi))).toMatchObject({
          primary: primaryWire?.blocks,
          editions: editionsWire.map(({ blocks }, index) => ({
            sourceRowId: editions.at(index)?.sourceRowId,
            blocks,
          })),
        });
        expect(projectionPieces(multi)).toEqual(
          standalone.flatMap(projectionPieces),
        );
        expect(replacedBlockAnchorsOf(new CitationDocument(multi))).toEqual(
          standalone.flatMap((ast) =>
            replacedBlockAnchorsOf(new CitationDocument(ast)),
          ),
        );
        return true;
      },
    ),
  );
});

/**
 * The emphasis kinds are one shape — a discriminator plus children — so
 * they are generated from their names rather than listed one arbitrary
 * at a time. A kind added to the union has to be added here too, or the
 * wire round trip below never sees it.
 */
const EMPHASIS_TYPES = [
  "bold",
  "italic",
  "underline",
  "superscript",
  "subscript",
] as const;

const REPORTER = {
  type: "reporter-citation",
  value: "347 U.S. 483",
} as const satisfies ReporterCitationIdentifier;

/**
 * Optional fields are spread in only when present, so the round trip
 * compares like with like.
 */
const pinOf = ([kind, start, end, withReporter]: [
  InlineCitationPinPart["kind"],
  string,
  string | undefined,
  boolean,
]): InlineCitationPin => ({
  raw: end === undefined ? start : `${start}-${end}`,
  parts: [{ kind, start, ...(end === undefined ? {} : { end }) }],
  ...(withReporter ? { reporter: REPORTER } : {}),
});

const annotatedCitation = ([children, annotation]: [
  Inline[],
  Pick<InlineDecisionCitation, "pin" | "target">,
]): Inline => ({
  type: "citation",
  cite: "Rep. 2019, 412",
  children,
  ...annotation,
});

/** The structured fields an annotated citation may carry. */
const citationAnnotation: fc.Arbitrary<
  Pick<InlineDecisionCitation, "pin" | "target">
> = fc.record(
  {
    target: fc.constantFrom<InlineCitationTarget>(
      { status: "identified", identifiers: [REPORTER] },
      { status: "unresolved", reason: "ambiguous-antecedent" },
    ),
    pin: fc
      .tuple(
        fc.constantFrom("page", "paragraph", "footnote"),
        fc.stringMatching(/^\*?\d{1,5}$/u),
        fc.option(fc.stringMatching(/^\d{1,5}$/u), { nil: undefined }),
        fc.boolean(),
      )
      .map(pinOf),
  },
  { requiredKeys: [] },
);

const legislationTarget: fc.Arbitrary<InlineLegislationTarget> = fc.record(
  {
    status: fc.constant("legislation"),
    series: fc.constantFrom(...LEGISLATION_SERIES),
    year: fc.integer({ min: 1950, max: 2099 }),
    number: fc.integer({ min: 1, max: 9999 }),
    appliedVersion: fc
      .date({
        min: new Date("1950-01-01T00:00:00Z"),
        max: new Date("2099-12-31T00:00:00Z"),
        noInvalidDate: true,
      })
      .map((date) => ({ date: date.toISOString().slice(0, 10) })),
  },
  { requiredKeys: ["status", "series", "year", "number"] },
);

const inlineTree: fc.Arbitrary<Inline> = fc.letrec<{ node: Inline }>((tie) => ({
  node: fc.oneof(
    { maxDepth: 3, depthSize: "small" },
    textContent.map((text): Inline => ({ type: "text", text })),
    fc.constant<Inline>({ type: "line-break" }),
    fc.constant<Inline>({ type: "page-anchor", label: "495" }),
    fc
      .tuple(
        fc.constantFrom(...EMPHASIS_TYPES),
        fc.array(tie("node"), { maxLength: 3 }),
      )
      .map(([type, children]): Inline => ({ type, children })),
    fc.array(tie("node"), { maxLength: 3 }).map((children): Inline => ({
      type: "link",
      href: "https://court.test/d",
      children,
    })),
    fc
      .tuple(fc.array(tie("node"), { maxLength: 3 }), citationAnnotation)
      .map(annotatedCitation),
    fc
      .tuple(fc.array(tie("node"), { maxLength: 3 }), legislationTarget)
      .map(([children, target]): Inline => ({
        type: "citation",
        cite: "Regulation (EU) 2016/679",
        children,
        target,
      })),
  ),
})).node;

const inlines = fc.array(inlineTree, { maxLength: 5 });

/**
 * The exact character sequence the tree carries, built independently of
 * `plainTextOf`: text verbatim, a line break as "\n", containers by
 * their children. Comparing against this, not against a length, is what
 * catches a substituted NBSP or a reordered run.
 */
const rawTextOf = (nodes: readonly Inline[]): string => {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") {
      out += node.text;
    } else if (node.type === "line-break") {
      out += "\n";
    } else if (hasInlineChildren(node)) {
      out += rawTextOf(node.children);
    }
  }
  return out;
};

const LETTER_RE = /\p{L}/gu;

/** Only the letters of a string, in order. */
const letters = (text: string): string => text.match(LETTER_RE)?.join("") ?? "";

describe("plainTextOf (properties)", () => {
  /**
   * The raw axis normalizes nothing. Every character in the tree
   * survives in place, so no whitespace run is squeezed, no NBSP is
   * folded and no edge is trimmed — exactly the guarantee the offset
   * consumers rely on.
   */
  test("is exactly the tree's character sequence", async () => {
    await assertProperty(
      "is exactly the tree's character sequence",
      fc.property(inlines, (tree) => {
        expect(plainTextOf(tree)).toBe(rawTextOf(tree));
      }),
      { numRuns: 400, seed: propertySeed() },
    );
  });

  /** No node's text depends on what sits beside it. */
  test("distributes over concatenation", async () => {
    await assertProperty(
      "distributes over concatenation",
      fc.property(inlines, inlines, (left, right) => {
        expect(plainTextOf([...left, ...right])).toBe(
          plainTextOf(left) + plainTextOf(right),
        );
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });
});

describe("projectPlainText (properties)", () => {
  /**
   * The normalized axis may move whitespace around. It may never lose,
   * add or reorder a letter: this text is what the corpus index matches
   * and what the reader is shown as the court's own words.
   */
  test("preserves the letters of the raw text", async () => {
    await assertProperty(
      "preserves the letters of the raw text",
      fc.property(inlines, (tree) => {
        expect(letters(projectPlainText(tree))).toBe(
          letters(plainTextOf(tree)),
        );
      }),
      { numRuns: 400, seed: propertySeed() },
    );
  });

  /**
   * Whitespace normalization cannot grow the canonical inline text.
   * Index delimiters are already present on that search axis.
   */
  test("search projection never grows canonical inline text", async () => {
    await assertProperty(
      "search projection never grows canonical inline text",
      fc.property(inlines, (tree) => {
        expect(projectPlainText(tree).length).toBeLessThanOrEqual(
          flattenInlineText(tree).length,
        );
      }),
      { numRuns: 400, seed: propertySeed() },
    );
  });
});

const cellSpan = fc.option(fc.integer({ min: 2, max: 4 }), { nil: undefined });

/**
 * The optional fields are spread in conditionally so an absent one is
 * absent rather than present-and-undefined: the wire round trip compares
 * the parsed object against this one, and `{ colSpan: undefined }` is not
 * what a reader rebuilds from JSON that never carried the key.
 */
const makeCell = ([cellInlines, colSpan, rowSpan, header]: [
  Inline[],
  number | undefined,
  number | undefined,
  boolean,
]): TableCell => ({
  inlines: cellInlines,
  plainText: "",
  ...(colSpan === undefined ? {} : { colSpan }),
  ...(rowSpan === undefined ? {} : { rowSpan }),
  ...(header ? { header: true as const } : {}),
});

const tableCell = fc
  .tuple(inlines, cellSpan, cellSpan, fc.boolean())
  .map(makeCell);

const HEADING_LEVELS = [1, 2, 3, 4, 5, 6] as const satisfies HeadingLevel[];

/** Identity the document arbitrary overwrites once the blocks are ordered. */
const BLANK = { id: "", anchorId: "", plainText: "" };

const makeHeading = ([level, blockInlines]: [
  HeadingLevel,
  Inline[],
]): Block => ({
  ...BLANK,
  type: "heading",
  level,
  inlines: blockInlines,
});

const makeParagraph = ([blockInlines, number]: [
  Inline[],
  number | undefined,
]): Block => ({
  ...BLANK,
  type: "paragraph",
  inlines: blockInlines,
  ...(number === undefined ? {} : { number }),
});

const makeTable = (rows: TableCell[][]): Block => ({
  ...BLANK,
  type: "table",
  rows,
});

const makeImage = (alt: string | undefined): Block => ({
  ...BLANK,
  type: "image",
  src: "https://assets.test/seal.png",
  ...(alt === undefined ? {} : { alt }),
  width: 120,
  height: 80,
});

const blockArbitrary: fc.Arbitrary<Block> = fc.oneof(
  fc.tuple(fc.constantFrom(...HEADING_LEVELS), inlines).map(makeHeading),
  fc
    .tuple(
      inlines,
      fc.option(fc.integer({ min: 1, max: 99 }), { nil: undefined }),
    )
    .map(makeParagraph),
  fc
    .array(fc.array(tableCell, { minLength: 1, maxLength: 3 }), {
      minLength: 1,
      maxLength: 3,
    })
    .map(makeTable),
  fc.option(textContent, { nil: undefined }).map(makeImage),
);

const identified = (block: Block, index: number): Block => ({
  ...block,
  id: `b${String(index)}`,
  anchorId: `b-${String(index)}`,
});

const documentAst: fc.Arbitrary<DocumentAst> = fc
  .array(blockArbitrary, { maxLength: 6 })
  .map((blocks) =>
    withProjectedPlainText({
      version: 1,
      source: {
        system: "test",
        documentId: "d",
        webUrl: "https://court.test/d",
        printUrl: "https://court.test/d/print",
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
      blocks: blocks.map(identified),
    }),
  );

test("every permutation of a valid document without footnote blocks remains readable", async () => {
  // The generator omits footnote blocks. Shuffling can join separate groups
  // with the same note id but different labels, which must still fail validation.
  const permutations = fc
    .tuple(documentAst, fc.constantFrom(...APPARATUS_ROLES))
    .chain(([ast, role]) => {
      const head: Block = {
        type: "paragraph",
        id: "head",
        anchorId: "head",
        role,
        inlines: [],
        plainText: "",
      };
      const body: Block = {
        type: "paragraph",
        id: "body",
        anchorId: "body",
        inlines: [],
        plainText: "",
      };
      const blocks = [head, body, ...ast.blocks];
      return fc
        .shuffledSubarray(blocks, { minLength: blocks.length })
        .map((shuffled) => ({
          original: { ...ast, blocks },
          shuffled: { ...ast, blocks: shuffled },
        }));
    });
  await assertProperty(
    "every permutation of a valid document without footnote blocks remains readable",
    fc.property(permutations, ({ original, shuffled }) => {
      expect(isDocumentAst(original)).toBe(true);
      expect(hasReadableAst(shuffled)).toBe(true);
    }),
  );
});

describe("wire round trip (properties)", () => {
  /**
   * Dropping a rebuildable `plainText` is lossless only while every kind
   * of block can rebuild it. Generated over every block kind rather than
   * sampled, because the failure is silent: a kind whose text the reader
   * cannot rebuild comes back with an empty string, not an error.
   */
  test("omitting the derivable text and parsing it back is the identity", async () => {
    await assertProperty(
      "omitting the derivable text and parsing it back is the identity",
      fc.property(documentAst, (ast) => {
        const wire = omitDerivablePlainText(ast);
        expect(parseDocumentAst(JSON.stringify(wire))).toEqual(ast);
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  /**
   * Stored provision spans are offsets into each piece's text, certified
   * by the projection digest. The read path sends the wire form and the
   * reader parses it back, so that trip must leave every piece's text and
   * the digest as they were.
   */
  test("preserves every piece's text and the projection digest", async () => {
    await assertProperty(
      "preserves every piece's text and the projection digest",
      fc.property(documentAst, async (ast) => {
        const served = parseDocumentAst(
          JSON.stringify(omitDerivablePlainText(ast)),
        );
        expect(served).not.toBeNull();
        if (served === null) {
          return;
        }
        expect(projectionPieces(served)).toEqual(projectionPieces(ast));
        expect(await projectionDigest(served)).toBe(
          await projectionDigest(ast),
        );
      }),
      { numRuns: 200, seed: propertySeed() },
    );
  });
});

test("raw inline projection removes only gaps removed by the published projection", async () => {
  const gap = fc.constantFrom(
    " ",
    "  ",
    "\u00a0",
    "\u202f",
    "\u2009",
    "\t",
    "\n",
    " \t\n",
  );
  const raw = fc.oneof(
    fc.constant("Súd\u00a0s a dnes  r u š í"),
    fc
      .array(
        fc.tuple(
          fc.constantFrom(
            "Súd",
            "s a",
            "r u š í",
            "x y z q",
            "v y z ý v a",
            "j e p o v i n n ý",
            "U Z N E S E N I E",
            "o d k l a d á a",
            "j e",
            "dnes",
            "a",
            "b",
            "c",
            "d",
          ),
          gap,
        ),
        { minLength: 1, maxLength: 20 },
      )
      .map((parts) => parts.flat().join("")),
  );
  const boundaries = (value: string) => {
    const offsets = new Set<number>();
    let count = 0;
    for (const char of value.trim()) {
      if (/\s/u.test(char)) {
        offsets.add(count);
      } else {
        count++;
      }
    }
    return offsets;
  };
  await assertProperty(
    "raw inline projection removes only gaps removed by the published projection",
    fc.property(raw, (text) => {
      const rawInlines = [{ type: "text", text }] as const;
      const published = projectPlainText(rawInlines, "published");
      expect(published).toBe(
        publishedSpacing(
          text
            .replaceAll("\u00a0", " ")
            .replaceAll(/(?<![ \t])[ \t]+\n/gu, "\n")
            .trim(),
        ),
      );
      const current = projectPlainText(rawInlines);
      expect(current.replaceAll(/\s/gu, "")).toBe(text.replaceAll(/\s/gu, ""));
      expect(boundaries(published).isSubsetOf(boundaries(current))).toBe(true);
    }),
  );
  expect(
    projectPlainText([{ type: "text", text: "Súd r u\u00a0š í rozsudok" }]),
  ).toBe("Súd ruší rozsudok");
});
