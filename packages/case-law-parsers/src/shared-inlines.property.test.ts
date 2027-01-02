/**
 * Properties of the shared inline-tree normalizers.
 *
 * `inlinesToPlainText` and `stripInlinePrefix` run on every HTML court
 * parser, and both are about where text ends up relative to markup —
 * the axis the cz-nss letter-spacing defect got wrong. Example tests
 * cover the tree shapes someone drew; these generate the shape.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  inlinesToPlainText,
  normalizeInlines,
} from "@stll/case-law-parsers/shared-inlines";
import { type Inline, plainTextOf } from "@stll/legal-ast/document-ast";
import { hasInlineChildren, IMAGE_PLACEHOLDER } from "@stll/legal-ast/inline";
import {
  normalizeInlineLine,
  stripInlinePrefix,
} from "@stll/legal-ast/inline-line";
import { textGapInline } from "@stll/legal-ast/text-gap";
import { assertProperty, propertySeed } from "@stll/property-testing";

// Seeded in PR CI so a counterexample is reproducible from the log, and
// unseeded under the nightly sweep so it explores new inputs. See
// propertySeed in @stll/property-testing.

/**
 * Text fragments mixing letters with every whitespace encoding a court
 * document carries, since whitespace is what these functions move.
 */
const textContent = fc
  .array(fc.constantFrom("a", "b", "č", " ", "  ", "\n", "\u00a0"), {
    minLength: 1,
    maxLength: 5,
  })
  .map((parts) => parts.join(""));

const inlineTree: fc.Arbitrary<Inline> = fc.letrec<{ node: Inline }>((tie) => ({
  node: fc.oneof(
    { maxDepth: 3, depthSize: "small" },
    textContent.map((text): Inline => ({ type: "text", text })),
    fc.constant<Inline>({ type: "line-break" }),
    fc
      .array(fc.integer({ min: 0, max: 9 }), { minLength: 1, maxLength: 4 })
      .map((digits): Inline => ({
        type: "superscript",
        children: [{ type: "text", text: digits.join("") }],
      })),
    fc
      .array(tie("node"), { maxLength: 3 })
      .map((children): Inline => ({ type: "bold", children })),
    fc
      .array(tie("node"), { maxLength: 3 })
      .map((children): Inline => ({ type: "italic", children })),
    fc.array(tie("node"), { maxLength: 3 }).map((children): Inline => ({
      type: "link",
      href: "https://court.test/d",
      children,
    })),
  ),
})).node;

const inlines = fc.array(inlineTree, { maxLength: 5 });

test("normalized inline lines preserve a single text axis and reach a fixed point", async () => {
  await assertProperty(
    "normalized inline lines preserve a single text axis and reach a fixed point",
    fc.property(inlines, (tree) => {
      const normalized = normalizeInlineLine(tree);
      expect(normalized.plainText).toBe(plainTextOf(tree).trim());
      expect(plainTextOf(normalized.inlines)).toBe(normalized.plainText);
      expect(normalizeInlineLine(normalized.inlines).inlines).toEqual(
        normalized.inlines,
      );
    }),
  );
});

/** A tree paired with a prefix length that actually bites into it. */
const treeAndPrefix = inlines.chain((tree) =>
  fc.tuple(
    fc.constant(tree),
    fc.integer({ min: 1, max: Math.max(1, plainTextOf(tree).length) }),
  ),
);

describe("inlinesToPlainText (properties)", () => {
  /**
   * Rendered offsets distribute over concatenation. Search projection
   * additionally reads a superscript's numeric base across list boundaries.
   */
  test("rendered text distributes over concatenation", async () => {
    await assertProperty(
      "rendered text distributes over concatenation",
      fc.property(inlines, inlines, (left, right) => {
        expect(plainTextOf([...left, ...right])).toBe(
          plainTextOf(left) + plainTextOf(right),
        );
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  /**
   * Emphasis is presentation, never content: wrapping a subtree in
   * bold, italic or a link must not change a single character of the
   * text a reader or the search index sees.
   */
  test("is unchanged by wrapping in emphasis or a link", async () => {
    await assertProperty(
      "is unchanged by wrapping in emphasis or a link",
      fc.property(inlines, (tree) => {
        const flat = inlinesToPlainText(tree);

        expect(inlinesToPlainText([{ type: "bold", children: tree }])).toBe(
          flat,
        );
        expect(inlinesToPlainText([{ type: "italic", children: tree }])).toBe(
          flat,
        );
        expect(
          inlinesToPlainText([
            { type: "link", href: "https://court.test/d", children: tree },
          ]),
        ).toBe(flat);
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });
});

describe("stripInlinePrefix (properties)", () => {
  /**
   * The core contract: removing `k` characters of prefix removes
   * exactly the first `k` characters of the flattened text, nesting
   * notwithstanding. Compared after `trimStart` on both sides because
   * the function also drops whitespace left at the head — see the
   * skipped property below for where it fails to.
   */
  test("removes exactly the first k characters of the plain text", async () => {
    await assertProperty(
      "removes exactly the first k characters of the plain text",
      fc.property(treeAndPrefix, ([tree, k]) => {
        const stripped = plainTextOf(stripInlinePrefix(tree, k));

        expect(stripped.trimStart()).toBe(
          plainTextOf(tree).slice(k).trimStart(),
        );
      }),
      { numRuns: 500, seed: propertySeed() },
    );
  });

  /** A non-positive prefix is documented to change nothing. */
  test("is a no-op for a non-positive prefix", async () => {
    await assertProperty(
      "is a no-op for a non-positive prefix",
      fc.property(inlines, fc.integer({ min: -5, max: 0 }), (tree, k) => {
        expect(plainTextOf(stripInlinePrefix(tree, k))).toBe(plainTextOf(tree));
      }),
      { numRuns: 200, seed: propertySeed() },
    );
  });

  /** Stripping at least the whole text leaves nothing behind. */
  test("empties the tree when the prefix covers all of it", async () => {
    await assertProperty(
      "empties the tree when the prefix covers all of it",
      fc.property(inlines, fc.nat({ max: 5 }), (tree, extra) => {
        const all = plainTextOf(tree).length + extra;

        expect(plainTextOf(stripInlinePrefix(tree, all))).toBe("");
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  /**
   * Regression for the defect this file was written to catch: the trim
   * reached only a top-level text node, so a paragraph's plain text
   * depended on where the publisher opened an emphasis tag.
   */
  test("trims exposed leading whitespace regardless of nesting", async () => {
    await assertProperty(
      "trims exposed leading whitespace regardless of nesting",
      fc.property(treeAndPrefix, ([tree, k]) => {
        expect(plainTextOf(stripInlinePrefix(tree, k))).toBe(
          plainTextOf(tree).slice(k).trimStart(),
        );
      }),
      { numRuns: 500, seed: propertySeed() },
    );
  });

  /**
   * The same document written two ways must strip to the same text. This
   * is the invariant the property above generalizes, spelled out on the
   * shape that actually occurs: a paragraph marker followed by a bold
   * opening.
   */
  test("strips a marker identically however the emphasis is nested", () => {
    const flat: Inline[] = [{ type: "text", text: "[1] Text" }];
    const behindBold: Inline[] = [
      { type: "text", text: "[1]" },
      { type: "bold", children: [{ type: "text", text: " Text" }] },
    ];
    const behindNestedLink: Inline[] = [
      { type: "text", text: "[1]" },
      {
        type: "link",
        href: "https://court.test/d",
        children: [
          { type: "bold", children: [{ type: "text", text: "  Text" }] },
        ],
      },
    ];

    for (const tree of [flat, behindBold, behindNestedLink]) {
      expect(plainTextOf(stripInlinePrefix(tree, 3))).toBe("Text");
    }
  });

  /**
   * A wrapper holding nothing but the exposed whitespace is dropped
   * rather than left as an empty emphasis span.
   */
  test("drops a wrapper emptied by the trim", () => {
    const tree: Inline[] = [
      { type: "text", text: "[1]" },
      { type: "italic", children: [{ type: "text", text: "   " }] },
      { type: "text", text: "Text" },
    ];

    expect(plainTextOf(stripInlinePrefix(tree, 3))).toBe("Text");
  });

  /**
   * Decision: a line-break exposed by the cut is dropped like any other
   * leading whitespace. It separated the marker from the body, and a
   * paragraph cannot open with an empty line. Keeping it would also
   * reintroduce the markup-shape dependence, since the same break
   * written as "\n" inside a text node is trimmed.
   */
  test("drops a line-break exposed at the new start", () => {
    const tree: Inline[] = [
      { type: "text", text: "ab" },
      { type: "line-break" },
      { type: "text", text: "cd" },
    ];

    expect(plainTextOf(stripInlinePrefix(tree, 2))).toBe("cd");
  });
});

const NORMALIZE_TOKENS = [
  "",
  " ",
  "  ",
  "\t",
  "\n",
  "\u00a0",
  " \n\t ",
  "a",
  "foo",
  "bar ",
  " baz",
  "  qux  ",
  "český\n text",
  "(1)",
  "„n“",
] as const;

const normalizeTextArbitrary: fc.Arbitrary<Inline> = fc.oneof(
  fc.record({
    type: fc.constant("text" as const),
    text: fc.constantFrom(...NORMALIZE_TOKENS),
  }),
  fc.record({
    type: fc.constant("text" as const),
    text: fc.constantFrom(...NORMALIZE_TOKENS),
    anonymized: fc.constant(true as const),
  }),
  fc.constant(IMAGE_PLACEHOLDER),
);

const normalizeLeafArbitrary = (withBreaks: boolean): fc.Arbitrary<Inline> =>
  withBreaks
    ? fc.oneof(
        { weight: 6, arbitrary: normalizeTextArbitrary },
        { weight: 1, arbitrary: fc.constant({ type: "line-break" as const }) },
        {
          weight: 1,
          arbitrary: fc.constant({ type: "page-anchor" as const, label: "42" }),
        },
        {
          weight: 1,
          arbitrary: fc.constant(textGapInline({ kind: "picture" })),
        },
      )
    : fc.oneof(
        { weight: 6, arbitrary: normalizeTextArbitrary },
        {
          weight: 1,
          arbitrary: fc.constant({ type: "page-anchor" as const, label: "42" }),
        },
        {
          weight: 1,
          arbitrary: fc.constant(textGapInline({ kind: "picture" })),
        },
      );

const wrapInlineChildren = (
  kind:
    | "bold"
    | "italic"
    | "underline"
    | "superscript"
    | "subscript"
    | "link"
    | "citation",
  children: Inline[],
): Inline => {
  if (kind === "link") {
    return { type: "link", href: "https://example.test/ref", children };
  }
  if (kind === "citation") {
    return { type: "citation", cite: "§ 1", children };
  }
  return { type: kind, children };
};

const normalizeTreeArbitrary = (withBreaks: boolean): fc.Arbitrary<Inline[]> =>
  fc.array(
    fc.letrec<{ node: Inline }>((tie) => ({
      node: fc.oneof(
        { maxDepth: 4, depthSize: "small" },
        normalizeLeafArbitrary(withBreaks),
        fc
          .tuple(
            fc.constantFrom(
              "bold" as const,
              "italic" as const,
              "underline" as const,
              "superscript" as const,
              "subscript" as const,
              "link" as const,
              "citation" as const,
            ),
            fc.array(tie("node"), { maxLength: 4 }),
          )
          .map(([kind, children]) => wrapInlineChildren(kind, children)),
      ),
    })).node,
    { maxLength: 6 },
  );

const expectedNormalizedPlainText = (nodes: readonly Inline[]): string => {
  const lines: string[] = [""];
  const visit = (items: readonly Inline[]): void => {
    for (const item of items) {
      if (item.type === "line-break") {
        lines.push("");
        continue;
      }
      if (item.type === "page-anchor") {
        continue;
      }
      if (item.type === "text") {
        lines[lines.length - 1] = `${lines.at(-1) ?? ""}${item.text}`;
        continue;
      }
      if (hasInlineChildren(item)) {
        visit(item.children);
      }
    }
  };
  visit(nodes);
  return lines.map((line) => line.replace(/\s+/gu, " ").trim()).join("\n");
};

const assertCleanNormalizedTree = (nodes: readonly Inline[]): void => {
  for (const node of nodes) {
    if (node.type === "text") {
      if (node.kind === "image") {
        continue;
      }
      expect(node.text.length).toBeGreaterThan(0);
      expect(node.text).not.toMatch(/[^\S ]| {2,}/u);
      continue;
    }
    if (node.type === "gap") {
      continue;
    }
    if (hasInlineChildren(node)) {
      expect(node.children.length).toBeGreaterThan(0);
      assertCleanNormalizedTree(node.children);
    }
  }
};

describe("normalizeInlines (properties)", () => {
  test("plain text equals source plain text with collapsed spaces and trimmed outer ends", async () => {
    await assertProperty(
      "normalizeInlines preserves plain text across nested inline trees",
      fc.property(normalizeTreeArbitrary(false), (tree) => {
        const snapshot = structuredClone(tree);
        const normalized = normalizeInlines(tree);
        const expected = inlinesToPlainText(tree, "rendered")
          .replace(/\s+/gu, " ")
          .trim();
        expect(inlinesToPlainText(normalized, "rendered")).toBe(expected);
        expect(normalizeInlines(normalized)).toEqual(normalized);
        assertCleanNormalizedTree(normalized);
        expect(tree).toEqual(snapshot);
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  test("preserves explicit line breaks and trims spaces around each line", async () => {
    await assertProperty(
      "normalizeInlines preserves explicit line breaks",
      fc.property(normalizeTreeArbitrary(true), (tree) => {
        const normalized = normalizeInlines(tree);
        expect(inlinesToPlainText(normalized, "rendered")).toBe(
          expectedNormalizedPlainText(tree),
        );
        expect(normalizeInlines(normalized)).toEqual(normalized);
        assertCleanNormalizedTree(normalized);
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });
});
