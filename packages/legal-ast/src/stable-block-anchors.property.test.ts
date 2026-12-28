import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import type { Block, DocumentAst } from "./document-ast.js";
import {
  isPositionalBlockAnchor,
  positionalBlockAnchor,
  withStableBlockAnchors,
} from "./stable-block-anchors.js";

type Draft = {
  text: string;
  kind: "paragraph" | "heading";
  /** The court's printed number; paragraphs only. */
  number: number | null;
  /** A publisher anchor the parser read from the source, kept as is. */
  publisherAnchor: string | null;
};

const blockOf = (draft: Draft, ordinal: number): Block => {
  const anchorId =
    draft.publisherAnchor ??
    positionalBlockAnchor({
      kind: draft.kind === "heading" ? "h" : "p",
      ordinal,
    });
  const common = {
    id: `b${String(ordinal)}`,
    anchorId,
    plainText: draft.text,
    inlines: [{ type: "text" as const, text: draft.text }],
  };
  return draft.kind === "heading"
    ? { ...common, type: "heading", level: 2 }
    : {
        ...common,
        type: "paragraph",
        ...(draft.number === null ? {} : { number: draft.number }),
      };
};
const repeated = (text: string, number: number | null = null): Draft => ({
  text,
  kind: "paragraph",
  number,
  publisherAnchor: null,
});

/** A parse: positional anchors are the block's place in the document. */
const parse = (drafts: readonly Draft[]): DocumentAst => ({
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
  blocks: drafts.map((draft, index) => blockOf(draft, index + 1)),
});

const anchorsByText = (ast: DocumentAst): Map<string, string> =>
  new Map(ast.blocks.map((block) => [block.plainText, block.anchorId]));

/** Drafts with distinct words, distinct court numbers and distinct publisher anchors. */
const drafts = fc
  .uniqueArray(fc.nat({ max: 10_000 }), { minLength: 1, maxLength: 30 })
  .chain((seeds) =>
    fc.tuple(
      ...seeds.map((seed) =>
        fc.record({
          text: fc.constant(`Odstavec ${String(seed)} rozsudku`),
          kind: fc.constantFrom<Draft["kind"]>("paragraph", "heading"),
          numbered: fc.boolean(),
          published: fc.nat({ max: 9 }),
        }),
      ),
    ),
  )
  .map((records) =>
    records.map(({ text, kind, numbered, published }, index): Draft => ({
      text,
      kind,
      number: kind === "paragraph" && numbered ? index + 1 : null,
      publisherAnchor: published === 0 ? `point${String(index + 1)}` : null,
    })),
  );

describe("stable block anchors", () => {
  test("a numbered paragraph is anchored by its court number, under its prefix", () => {
    const ast = parse([
      { text: "Výrok", kind: "heading", number: null, publisherAnchor: null },
      repeated("Žaloba se zamítá.", 12),
    ]);
    const prefixed = {
      ...ast,
      blocks: ast.blocks.map((block) => ({
        ...block,
        anchorId: `dissent-7-${block.anchorId}`,
      })),
    };
    expect(withStableBlockAnchors(ast).blocks.at(1)?.anchorId).toBe("n12");
    expect(withStableBlockAnchors(prefixed).blocks.at(1)?.anchorId).toBe(
      "dissent-7-n12",
    );
  });

  test("a repeated court number keeps each block's anchor when another joins the group", () => {
    const numbers = (...words: string[]) =>
      withStableBlockAnchors(parse(words.map((word) => repeated(word, 1))));
    const pair = ["První odstavec výroku.", "Druhý odstavec."];
    const before = numbers(...pair);
    const after = numbers("Vložený odstavec.", ...pair);
    const anchorOf = (ast: DocumentAst, text: string) =>
      ast.blocks.find((block) => block.plainText === text)?.anchorId;
    for (const text of pair) {
      expect(anchorOf(after, text)).toBe(anchorOf(before, text));
    }
    // No block of a repeated group holds the bare number another could take.
    expect(after.blocks.some(({ anchorId }) => anchorId === "n1")).toBe(false);
    // A number printed once is still the anchor itself.
    expect(numbers("Jediný odstavec.").blocks.at(0)?.anchorId).toBe("n1");
  });

  test("an in-document link follows its renamed target", () => {
    const ast = parse([repeated("Viz bod 2."), repeated("Bod 2.", 2)]);
    const target = ast.blocks.at(0);
    if (target?.type !== "paragraph") {
      panic("Expected a paragraph");
    }
    target.inlines = [{ type: "link", href: "#p-2", children: target.inlines }];
    const first = withStableBlockAnchors(ast).blocks.at(0);
    expect(first?.type === "paragraph" ? first.inlines.at(0) : null).toEqual({
      type: "link",
      href: "#n2",
      children: [{ type: "text", text: "Viz bod 2." }],
    });
  });

  test("stable block anchors are unique, never positional, and keep publisher anchors", async () => {
    await assertProperty(
      "stable block anchors are unique, never positional, and keep publisher anchors",
      fc.property(drafts, (input) => {
        const ast = parse(input);
        const stable = withStableBlockAnchors(ast);
        const anchors = stable.blocks.map(({ anchorId }) => anchorId);
        expect(new Set(anchors).size).toBe(anchors.length);
        for (const [index, block] of stable.blocks.entries()) {
          const draft = input[index];
          expect(isPositionalBlockAnchor(block.anchorId)).toBe(false);
          if (draft?.publisherAnchor !== null && draft !== undefined) {
            expect(block.anchorId).toBe(draft.publisherAnchor);
          } else if (draft?.number !== null && draft !== undefined) {
            expect(block.anchorId).toBe(`n${String(draft.number)}`);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  test("stable block anchors are a fixed point", async () => {
    await assertProperty(
      "stable block anchors are a fixed point",
      fc.property(drafts, (input) => {
        const once = withStableBlockAnchors(parse(input));
        expect(withStableBlockAnchors(once)).toEqual(once);
      }),
      { numRuns: 300 },
    );
  });

  test("stable block anchors survive unrelated insertions, removals and reclassification", async () => {
    await assertProperty(
      "stable block anchors survive unrelated insertions, removals and reclassification",
      fc.property(
        drafts,
        fc.nat(),
        fc.nat(),
        fc.nat(),
        (input, insertAt, removeAt, flipAt) => {
          const before = anchorsByText(withStableBlockAnchors(parse(input)));
          const inserted = repeated("Nově vložený odstavec");
          const edited = [...input];
          edited.splice(insertAt % (edited.length + 1), 0, inserted);
          const removed = edited.splice(removeAt % edited.length, 1).at(0);
          // Reclassifying an unnumbered block is a heading read as a paragraph
          // or the other way round; its words are unchanged.
          const flipIndex = flipAt % edited.length;
          const flipped = edited[flipIndex];
          if (flipped?.number === null) {
            edited[flipIndex] = {
              ...flipped,
              kind: flipped.kind === "heading" ? "paragraph" : "heading",
            };
          }
          const after = anchorsByText(withStableBlockAnchors(parse(edited)));
          for (const [text, anchor] of before) {
            if (text === removed?.text) {
              continue;
            }
            expect(after.get(text)).toBe(anchor);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

test("suffixes match the restarting allocator", async () => {
  await assertProperty(
    "suffixes match the restarting allocator",
    fc.property(
      fc.array(fc.constantFrom("Appeal", "Dismissed", "Granted"), {
        maxLength: 30,
      }),
      fc.integer({ min: 2, max: 6 }),
      (words, n) => {
        const base = (word: string) =>
          withStableBlockAnchors(parse([repeated(word)])).blocks.at(0)
            ?.anchorId ?? panic("Missing anchor");
        const kept = `${base("Appeal")}-${String(n)}`;
        const used = new Set([kept]);
        const old = words.map((word) => {
          const stem = base(word);
          let candidate = stem;
          for (let i = 2; used.has(candidate); i++) {
            candidate = `${stem}-${String(i)}`;
          }
          used.add(candidate);
          return candidate;
        });
        const blocks = [
          ...words.map((word) => repeated(word)),
          { ...repeated("Order"), publisherAnchor: kept },
        ];
        expect(
          withStableBlockAnchors(parse(blocks)).blocks.map((b) => b.anchorId),
        ).toEqual([...old, kept]);
      },
    ),
  );
});
test("twenty thousand repeated edition paragraphs", () => {
  const ast = parse([repeated("Reasons")]);
  const blocks = parse([
    repeated("Introduction"),
    ...Array.from({ length: 20_000 }, () => repeated("Affirmed.")),
  ]).blocks.map((b) => ({ ...b, anchorId: `o1-html-${b.anchorId}` }));
  expect(
    withStableBlockAnchors({
      ...ast,
      furtherEditions: [{ sourceRowId: "1-html", blocks }],
    }).furtherEditions?.[0]?.blocks.at(-1)?.anchorId,
  ).toEndWith("-20000");
}, 3000);
