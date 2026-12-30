import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  createReaderTextQuoteLocator,
  placeReaderMarks,
  READER_TEXT_QUOTE_CONTEXT_LENGTH,
  readerTextQuoteContext,
  readerTextQuoteKey,
  readerTextQuoteMatchesAt,
  readerTextQuoteOccurrences,
} from "./reader-text-quote.js";
import type {
  ReaderTextPiece,
  ReaderTextQuotePlacement,
  ReaderTextQuoteSelector,
} from "./reader-text-quote.js";

/** A mark as the reader stores it: the words at a position, with context. */
const markOn = (
  pieces: readonly ReaderTextPiece[],
  anchorId: string,
  quote: string,
  occurrence = 0,
): ReaderTextQuoteSelector => {
  const piece = pieces.find((candidate) => candidate.anchorId === anchorId);
  if (piece === undefined) {
    throw new Error(`No piece ${anchorId}`);
  }
  let startOffset = -1;
  for (let seen = 0; seen <= occurrence; seen += 1) {
    startOffset = piece.text.indexOf(quote, startOffset + 1);
  }
  if (startOffset === -1) {
    throw new Error(`No "${quote}" in ${anchorId}`);
  }
  const endOffset = startOffset + quote.length;
  return {
    blockAnchorId: anchorId,
    startOffset,
    endOffset,
    quote,
    ...readerTextQuoteContext(piece.text, { startOffset, endOffset }),
  };
};

const wordsAt = (
  pieces: readonly ReaderTextPiece[],
  placement: ReturnType<ReturnType<typeof createReaderTextQuoteLocator>>,
): string | null => {
  if (placement.status !== "placed") {
    return null;
  }
  const piece = pieces.find(
    (candidate) => candidate.anchorId === placement.blockAnchorId,
  );
  return piece?.text.slice(placement.startOffset, placement.endOffset) ?? null;
};

describe("reader marks across a re-parse", () => {
  // The publisher's hard-wrapped reasons, first read as three paragraphs and
  // then, re-parsed, with the first two joined: `p-reasons-2` moves from
  // "przepisy ustawy." to "Skarga została oddalona."
  const before = [
    { kind: "body" as const, anchorId: "p-reasons-1", text: "Sąd rozważył" },
    {
      kind: "body" as const,
      anchorId: "p-reasons-2",
      text: "przepisy ustawy.",
    },
    {
      kind: "body" as const,
      anchorId: "p-reasons-3",
      text: "Skarga została oddalona.",
    },
  ];
  const after = [
    {
      kind: "body" as const,
      anchorId: "p-reasons-1",
      text: "Sąd rozważył\nprzepisy ustawy.",
    },
    {
      kind: "body" as const,
      anchorId: "p-reasons-2",
      text: "Skarga została oddalona.",
    },
  ];

  test("a position from another revision cannot resolve duplicate quotes", () => {
    const pieces = [
      { kind: "body" as const, anchorId: "p-1", text: "Notice of appeal" },
      { kind: "body" as const, anchorId: "p-2", text: "Notice of appeal" },
    ];
    const selector = markOn(pieces, "p-1", "Notice");
    expect(createReaderTextQuoteLocator(pieces)(selector).status).toBe(
      "placed",
    );
    const locate = createReaderTextQuoteLocator(pieces, "require-unique");
    expect(locate(selector)).toEqual({
      status: "orphaned",
      reason: "quote_ambiguous",
    });
    expect(locate({ ...selector, quoteSuffix: "" }).status).toBe("orphaned");
  });

  test("a join loses a short whole line but keeps a mark in the next paragraph", () => {
    const locate = createReaderTextQuoteLocator(after);
    const statute = locate(markOn(before, "p-reasons-2", "przepisy ustawy."));
    const ruling = locate(markOn(before, "p-reasons-3", "oddalona"));

    expect(statute.status).toBe("orphaned");
    expect(wordsAt(after, ruling)).toBe("oddalona");
  });

  test("never draws the stored anchor's new words", () => {
    // The stored position, read naively, now holds "Skarga została o".
    const mark = markOn(before, "p-reasons-2", "przepisy ustawy.");
    expect(
      readerTextQuoteMatchesAt(after[1]?.text ?? "", {
        startOffset: mark.startOffset,
        endOffset: mark.endOffset,
        quote: mark.quote,
      }),
    ).toBe(false);
    expect(createReaderTextQuoteLocator(after)(mark)).not.toMatchObject({
      blockAnchorId: "p-reasons-2",
    });
  });

  test("follows the words when a split paragraph renumbers the anchors", () => {
    const split = [
      { kind: "body" as const, anchorId: "p-1", text: "Sąd rozważył" },
      { kind: "body" as const, anchorId: "p-2", text: "przepisy ustawy." },
      { kind: "body" as const, anchorId: "p-3", text: "Skarga została" },
      { kind: "body" as const, anchorId: "p-4", text: "oddalona." },
    ];
    const joined = [
      {
        kind: "body" as const,
        anchorId: "p-1",
        text: "Sąd rozważył przepisy ustawy.",
      },
      {
        kind: "body" as const,
        anchorId: "p-2",
        text: "Skarga została oddalona.",
      },
    ];
    const placement = createReaderTextQuoteLocator(split)(
      markOn(joined, "p-2", "oddalona"),
    );

    expect(placement).toMatchObject({ status: "placed", blockAnchorId: "p-4" });
    expect(wordsAt(split, placement)).toBe("oddalona");
  });

  test("tells a repeated quote apart by the words around it", () => {
    const original = [
      {
        kind: "body" as const,
        anchorId: "p-1",
        text: "Na podstawie art. 5 ustawy sąd oddalił skargę.",
      },
      {
        kind: "body" as const,
        anchorId: "p-2",
        text: "Na podstawie art. 5 ustawy organ umorzył postępowanie.",
      },
    ];
    // A heading parsed out of the text pushes both paragraphs down one.
    const reparsed = [
      { kind: "body" as const, anchorId: "p-1", text: "Uzasadnienie" },
      { kind: "body" as const, anchorId: "p-2", text: original[0]?.text ?? "" },
      { kind: "body" as const, anchorId: "p-3", text: original[1]?.text ?? "" },
    ];
    const mark = markOn(original, "p-2", "art. 5 ustawy");
    // The stored position holds the same words in the other paragraph.
    expect(readerTextQuoteMatchesAt(reparsed[1]?.text ?? "", mark)).toBeTrue();

    expect(createReaderTextQuoteLocator(reparsed)(mark)).toEqual({
      status: "placed",
      blockAnchorId: "p-3",
      startOffset: mark.startOffset,
      endOffset: mark.endOffset,
    });
  });

  test("orphans a repeated quote nothing around it tells apart", () => {
    const original = [
      { kind: "body" as const, anchorId: "p-1", text: "Uzasadnienie" },
      { kind: "body" as const, anchorId: "p-2", text: "art. 5 ustawy" },
    ];
    const reparsed = [
      { kind: "body" as const, anchorId: "p-1", text: "art. 5 ustawy" },
      { kind: "body" as const, anchorId: "p-2", text: "Uzasadnienie" },
      { kind: "body" as const, anchorId: "p-3", text: "art. 5 ustawy" },
    ];

    expect(
      createReaderTextQuoteLocator(reparsed)(
        markOn(original, "p-2", "art. 5 ustawy"),
      ),
    ).toEqual({ status: "orphaned", reason: "quote_ambiguous" });
  });

  test("never moves a mark onto the same words where its context is missing", () => {
    // Made on "QUOTE" after "before"; the passage is gone and the document
    // keeps the words only at its very start, with nothing before them.
    const mark = markOn(
      [{ kind: "body" as const, anchorId: "p-1", text: "before QUOTE tail" }],
      "p-1",
      "QUOTE",
    );

    expect(
      createReaderTextQuoteLocator([
        { kind: "body" as const, anchorId: "p-1", text: "QUOTE tail" },
      ])(mark),
    ).toEqual({ status: "orphaned", reason: "quote_not_found" });
    expect(
      createReaderTextQuoteLocator([
        { kind: "body" as const, anchorId: "p-1", text: "other words" },
        { kind: "body" as const, anchorId: "p-2", text: "QUOTE tail" },
      ])(
        markOn(
          [{ kind: "body" as const, anchorId: "p-1", text: "QUOTE" }],
          "p-1",
          "QUOTE",
        ),
      ),
    ).toMatchObject({ status: "orphaned" });
  });

  test("a split that leaves the twin at a block edge is not ambiguous", () => {
    // Two occurrences; the reader marked the second. A split puts the first
    // at the start of the document, where its prefix has nothing to match.
    const original = [
      {
        kind: "body" as const,
        anchorId: "p-1",
        text: "art. 5 ustawy oraz dalej, a także art. 5 ustawy",
      },
    ];
    const mark = markOn(original, "p-1", "art. 5 ustawy", 1);
    const split = [
      {
        kind: "body" as const,
        anchorId: "p-1",
        text: "art. 5 ustawy oraz dalej,",
      },
      { kind: "body" as const, anchorId: "p-2", text: "a także art. 5 ustawy" },
    ];

    expect(createReaderTextQuoteLocator(split)(mark)).toEqual({
      status: "placed",
      blockAnchorId: "p-2",
      startOffset: 8,
      endOffset: 21,
    });
  });

  test("compacts each block once, however many marks it holds", () => {
    // Work counted, not timed: every compaction reads the block's text once.
    const words = Array.from(
      { length: 2000 },
      (_unused, index) => `słowo${String(index)}`,
    );
    const text = words.join(" ");
    let reads = 0;
    const block = {
      kind: "body" as const,
      anchorId: "p-1",
      get text() {
        reads += 1;
        return text;
      },
    };
    const marks = words
      .filter((_word, index) => index % 20 === 0)
      .map((word) =>
        markOn(
          [{ kind: "body" as const, anchorId: "p-1", text }],
          "p-1",
          `${word} `,
        ),
      );
    const locate = createReaderTextQuoteLocator([block]);

    for (const mark of marks) {
      expect(locate(mark).status).toBe("placed");
    }
    expect(marks.length).toBe(100);
    expect(reads).toBe(1);

    // The other path, every mark searched for after a re-parse, shares it.
    reads = 0;
    const moved = createReaderTextQuoteLocator([
      { kind: "body" as const, anchorId: "p-0", text: "Nagłówek" },
      block,
    ]);
    for (const mark of marks) {
      expect(moved({ ...mark, blockAnchorId: "p-0" }).status).toBe("placed");
    }
    expect(reads).toBe(1);
  });

  test("orphans a mark whose words the text no longer has", () => {
    expect(
      createReaderTextQuoteLocator([
        {
          kind: "body" as const,
          anchorId: "p-reasons-1",
          text: "Sąd rozważył.",
        },
      ])(markOn(before, "p-reasons-3", "oddalona")),
    ).toEqual({ status: "orphaned", reason: "quote_not_found" });
  });

  test("keeps the marks it places and sets the rest aside with the reason", () => {
    const kept = {
      ...markOn(before, "p-reasons-2", "przepisy ustawy."),
      id: "kept",
    };
    const gone = { ...markOn(before, "p-reasons-1", "rozważył"), id: "gone" };
    const marks = [kept, gone];
    const result = placeReaderMarks(marks, [
      { kind: "body" as const, anchorId: "p-1", text: "przepisy ustawy." },
    ]);

    expect(result.placed).toEqual([
      {
        ...kept,
        blockAnchorId: "p-1",
        startOffset: 0,
        endOffset: 16,
      },
    ]);
    expect(result.orphaned).toEqual([
      { mark: gone, reason: "quote_not_found" },
    ]);
  });
});

describe("a mark's stored context", () => {
  test("keeps the context length either side and never splits a pair", () => {
    // The context length falls inside an emoji's surrogate pair on both
    // sides, so a cut there would store half a character.
    const emoji = "😀";
    const filler = "a".repeat(READER_TEXT_QUOTE_CONTEXT_LENGTH - 1);
    const text = `x${emoji}${filler}QUOTE${filler}${emoji}x`;
    const startOffset = text.indexOf("QUOTE");
    const context = readerTextQuoteContext(text, {
      startOffset,
      endOffset: startOffset + "QUOTE".length,
    });

    expect(context).toEqual({ quotePrefix: filler, quoteSuffix: filler });
  });
});

/**
 * A document re-parsed: the same words, segmented into other paragraphs,
 * with new paragraphs (a heading the parser now recognises) in between.
 * Every word is unique except one repeated phrase, which always sits between
 * unique words when a mark is made, so what tells its occurrences apart is
 * the context and nothing else.
 */
const REPEATED = ["art.", "5", "ustawy"] as const;

type Token = { id: number; text: string };

type ReparseCase = {
  before: Token[][];
  after: Token[][];
  mark: { paragraph: number; from: number; to: number };
  joiner: " " | "\n";
};

const reparseCase = fc
  .record({
    paragraphs: fc.array(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
      { minLength: 1, maxLength: 5 },
    ),
    cuts: fc.array(fc.boolean(), { maxLength: 80 }),
    inserts: fc.array(fc.nat({ max: 12 }), { maxLength: 3 }),
    pick: fc.tuple(fc.nat(), fc.nat(), fc.nat()),
    joiner: fc.constantFrom(" " as const, "\n" as const),
  })
  .map(({ cuts, inserts, joiner, paragraphs, pick }): ReparseCase => {
    let nextId = 0;
    const unique = (): Token => {
      nextId += 1;
      return { id: nextId, text: `słowo${String(nextId)}` };
    };
    // Each paragraph: unique words, with the repeated phrase between two
    // unique words wherever the generator asked for it.
    const before = paragraphs.map((repeats) => {
      const tokens: Token[] = [unique()];
      for (const repeat of repeats) {
        if (repeat) {
          for (const text of REPEATED) {
            nextId += 1;
            tokens.push({ id: nextId, text });
          }
        }
        tokens.push(unique());
      }
      return tokens;
    });
    const all = before.flat();
    const after: Token[][] = [[]];
    for (const [index, token] of all.entries()) {
      after.at(-1)?.push(token);
      if (index < all.length - 1 && cuts[index % Math.max(cuts.length, 1)]) {
        after.push([]);
      }
    }
    for (const at of inserts) {
      nextId += 1;
      after.splice(at % (after.length + 1), 0, [
        { id: -nextId, text: `Nagłówek${String(nextId)}` },
      ]);
    }
    const paragraph = pick[0] % before.length;
    const length = before[paragraph]?.length ?? 1;
    const from = pick[1] % length;
    const to = from + 1 + (pick[2] % (length - from));
    return { before, after, mark: { paragraph, from, to }, joiner };
  });

const piecesOf = (
  paragraphs: readonly Token[][],
  joiner: string,
): ReaderTextPiece[] =>
  paragraphs.map((tokens, index) => ({
    kind: "body",
    anchorId: `p-${String(index + 1)}`,
    text: tokens.map((token) => token.text).join(joiner),
  }));

/** The token ids a span of a paragraph covers exactly, or null. */
const tokensCovering = (
  tokens: readonly Token[],
  joiner: string,
  startOffset: number,
  endOffset: number,
): number[] | null => {
  const covered: number[] = [];
  let offset = 0;
  let startsOnToken = false;
  let endsOnToken = false;
  for (const token of tokens) {
    const end = offset + token.text.length;
    if (offset === startOffset) {
      startsOnToken = true;
    }
    if (offset >= startOffset && end <= endOffset) {
      covered.push(token.id);
    }
    if (end === endOffset) {
      endsOnToken = true;
    }
    offset = end + joiner.length;
  }
  return startsOnToken && endsOnToken ? covered : null;
};

/** The mark the reader made on the case's paragraph, as it is stored. */
const selectorFor = ({ before, joiner, mark }: ReparseCase) => {
  const piece = piecesOf(before, joiner)[mark.paragraph];
  if (piece === undefined) {
    throw new Error("The generator picked no paragraph");
  }
  const tokens = before[mark.paragraph] ?? [];
  const marked = tokens.slice(mark.from, mark.to);
  const startOffset = tokens
    .slice(0, mark.from)
    .reduce((sum, token) => sum + token.text.length + joiner.length, 0);
  const quote = marked.map((token) => token.text).join(joiner);
  const endOffset = startOffset + quote.length;
  const selector: ReaderTextQuoteSelector = {
    blockAnchorId: piece.anchorId,
    startOffset,
    endOffset,
    quote,
    ...readerTextQuoteContext(piece.text, { startOffset, endOffset }),
  };
  return { marked, piece, quote, selector };
};

describe("reader marks over any re-segmentation", () => {
  test("a mark lands on the words it was made on, or is orphaned", async () => {
    await assertProperty(
      "a mark lands on the words it was made on, or is orphaned",
      fc.property(reparseCase, (reparse) => {
        const { after, joiner } = reparse;
        const { marked, piece, selector } = selectorFor(reparse);
        const { endOffset, startOffset } = selector;
        const beforePieces = piecesOf(reparse.before, joiner);
        const afterPieces = piecesOf(after, joiner);

        // The text unchanged: the mark stays exactly where it was.
        expect(createReaderTextQuoteLocator(beforePieces)(selector)).toEqual({
          status: "placed",
          blockAnchorId: piece.anchorId,
          startOffset,
          endOffset,
        });

        const placement = createReaderTextQuoteLocator(afterPieces)(selector);
        if (placement.status === "orphaned") {
          return;
        }
        const index = afterPieces.findIndex(
          (candidate) => candidate.anchorId === placement.blockAnchorId,
        );
        expect(
          tokensCovering(
            after[index] ?? [],
            joiner,
            placement.startOffset,
            placement.endOffset,
          ),
        ).toEqual(marked.map((token) => token.id));
      }),
    );
  });

  test("a unique passage with context or enough words survives re-segmentation", async () => {
    await assertProperty(
      "a unique passage with context or enough words survives re-segmentation",
      fc.property(reparseCase, (reparse) => {
        const { marked, quote, selector } = selectorFor(reparse);
        // Only the boundaries move: no new text next to the passage.
        const after = reparse.after.filter((tokens) =>
          tokens.every((token) => token.id > 0),
        );
        const afterPieces = piecesOf(after, reparse.joiner);
        const markedIds = marked.map((token) => token.id).join(",");
        const keptTogether = after.some((tokens) =>
          `,${tokens.map((token) => token.id).join(",")},`.includes(
            `,${markedIds},`,
          ),
        );
        const occurrences = afterPieces
          .map(
            (candidate) =>
              readerTextQuoteOccurrences(candidate.text, quote).length,
          )
          .reduce((sum, count) => sum + count, 0);
        if (
          !keptTogether ||
          occurrences !== 1 ||
          (!selector.quotePrefix &&
            !selector.quoteSuffix &&
            readerTextQuoteKey(quote).length < 32)
        ) {
          return;
        }

        expect(createReaderTextQuoteLocator(afterPieces)(selector).status).toBe(
          "placed",
        );
      }),
    );
  });
});

const line = (
  text: string,
  kind: ReaderTextPiece["kind"] = "body",
): ReaderTextPiece => ({
  anchorId: "new",
  text,
  kind,
});
const whole = (quote: string, blockAnchorId = "old") => ({
  quote,
  blockAnchorId,
  startOffset: 0,
  endOffset: quote.length,
  quotePrefix: "",
  quoteSuffix: "",
});
const summary = "supplement-summary:0";

test("a missing summary cannot move to the same words in the body", () => {
  expect(
    createReaderTextQuoteLocator([line("Dismissed")])(
      whole("Dismissed", summary),
    ).status,
  ).toBe("orphaned");
});

test("a summary can move to the document's own summary section", () => {
  expect(
    createReaderTextQuoteLocator([
      line("Dismissed", {
        fields: ["supplement-legal-sentence", "supplement-summary"],
      }),
    ])(whole("Dismissed", summary)).status,
  ).toBe("placed");
});

test("a plain text heading moves to a paragraph", () => {
  expect(
    createReaderTextQuoteLocator([line("Odůvodnění:")])(
      whole("Odůvodnění:", "fulltext:0"),
    ).status,
  ).toBe("placed");
});

test("two body lines with the same words give no single place", () => {
  expect(
    createReaderTextQuoteLocator([
      line("Dismissed"),
      { ...line("Dismissed"), anchorId: "other" },
    ])(whole("Dismissed")).status,
  ).toBe("orphaned");
});

test("a whole line cannot move to the start of a longer line", () => {
  expect(
    createReaderTextQuoteLocator([line("Dismissed with costs")])(
      whole("Dismissed"),
    ).status,
  ).toBe("orphaned");
});

test("a long summary moves to the document's own summary", () => {
  const text = "The appeal was dismissed with costs in full.";
  expect(
    createReaderTextQuoteLocator([
      line(text, { fields: ["supplement-abstract"] }),
    ])(whole(text, summary)).status,
  ).toBe("placed");
});

test("a reused anchor keeps a whole line mark whose words still start the block", () => {
  expect(
    createReaderTextQuoteLocator([line("Dismissed with costs")])(
      whole("Dismissed", "new"),
    ).status,
  ).toBe("placed");
});

test("a short mark without stored context from the middle of a line goes to the notice", () => {
  expect(
    createReaderTextQuoteLocator([line("The rent fell.")])({
      ...whole("rent"),
      startOffset: 4,
      endOffset: 8,
    }).status,
  ).toBe("orphaned");
});

test("the split original and an intact copy count as two occurrences", () => {
  expect(
    createReaderTextQuoteLocator([
      line("Appeal"),
      { ...line("dismissed"), anchorId: "rest" },
      { ...line("Appeal dismissed"), anchorId: "copy" },
    ])(whole("Appeal dismissed")),
  ).toEqual({ status: "orphaned", reason: "quote_ambiguous" });
});

test("a separate summary and a body line both count in the reader", () => {
  const field = {
    ...line("Dismissed", "supplement-summary"),
    anchorId: summary,
  };
  expect(
    createReaderTextQuoteLocator([field, line("Dismissed")])(whole("Dismissed"))
      .status,
  ).toBe("orphaned");
  expect(createReaderTextQuoteLocator([field])(whole("Dismissed")).status).toBe(
    "orphaned",
  );
});

test("now here and nowhere have different word boundaries", () => {
  for (const [from, to] of [
    ["now here", "nowhere"],
    ["nowhere", "now here"],
  ] as const) {
    expect(createReaderTextQuoteLocator([line(to)])(whole(from)).status).toBe(
      "orphaned",
    );
  }
});

test("stored context still matches across blocks, inside words and beside other occurrences", () => {
  for (const [quote, quotePrefix, quoteSuffix, blocks] of [
    ["dismissed", "Appeal ", "", ["Appeal", "dismissed"]],
    ["rent", "net ", "", ["internet rent"]],
    ["paid", "over", "", ["over", "paid"]],
    ["Dismissed", "Order\n", "", ["Order\nDismissed"]],
    ["Dismissed", "Order\n", "", ["Order", "Dismissed"]],
    ["Appeal", "", " dismissed", ["Appeal dismissedly"]],
    ["order", "here ", "", ["nowhere order"]],
    [
      "rent",
      "The ",
      " is due.",
      ["The rent is due.", "This is a different case."],
    ],
    ["d", "abc", "", ["a", "b", "c", "d"]],
    ["here", "now ", "", ["nowhere"]],
    ["rent", "The ", "", ["The rent", "rent"]],
  ] as const) {
    const pieces = blocks.map((text, i) => ({
      ...line(text),
      anchorId: String(i),
    }));
    const selector = { ...whole(quote), quotePrefix, quoteSuffix };
    const placement = createReaderTextQuoteLocator(pieces)(selector);
    expect(wordsAt(pieces, placement)).toBe(quote);
  }
  expect(
    createReaderTextQuoteLocator([
      line("Appeal", "supplement-abstract"),
      { ...line("dismissed"), anchorId: "body" },
    ])({ ...whole("dismissed"), quotePrefix: "Appeal " }),
  ).toMatchObject({
    status: "placed",
    blockAnchorId: "body",
  });
});

test("letter spaced headings and spaces before punctuation keep their marks", () => {
  for (const [from, to] of [
    ["Order:", "Order :"],
    ["الحكم:", "الحكم\u00a0:"],
    ["ACT", "A C T"],
    ["US", "U\tS"],
    ["ORDER", "O\u00a0R\u00a0D\u00a0E\u00a0R"],
    ["Odůvodnění:", "O d ů v o d n ě n í :"],
    ["Odůvodnění:", "O d ů v o d n ě n í :".replaceAll(" ", "\u00a0")],
    ["V ě c", "Věc"],
    ["Odůvodnění :", "Odůvodnění:"],
  ] as const) {
    expect(createReaderTextQuoteLocator([line(to)])(whole(from)).status).toBe(
      "placed",
    );
  }
});

test("spaces do not count toward the short quote limit", () => {
  for (const length of [31, 32]) {
    const quote = `${"a".repeat(length - 1)}   X`;
    expect(
      createReaderTextQuoteLocator([line(`${quote} more`)])(whole(quote))
        .status,
    ).toBe(length === 32 ? "placed" : "orphaned");
  }
});

test("after removing, hiding, splitting, joining or moving blocks a short mark stays on its passage or in the notice", async () => {
  await assertProperty(
    "after removing, hiding, splitting, joining or moving blocks a short mark stays on its passage or in the notice",
    fc.property(
      fc
        .array(fc.constantFrom("Appeal", "Costs", "Order", "Dismissed"), {
          minLength: 2,
          maxLength: 4,
        })
        .filter((parts) => parts.join("").length < 32),
      fc.nat(),
      (words, index) => {
        // Fresh anchors exclude reused positions. Short lines exclude long twins.
        // Exclude hidden twins: an identical body copy only appears alongside the split original.
        const text = words.join(" ");
        const own = { ...line(text), anchorId: "own" };
        const other = line(`${text} upheld`);
        const hidden = {
          ...line(text, "supplement-abstract"),
          anchorId: "abstract",
        };
        const original = { ...own, anchorId: "original" };
        const mark = markOn([original, other, hidden], original.anchorId, text);
        const cut = 1 + (index % (text.length - 1));
        const edits = [
          [other],
          [hidden],
          [
            line(text.slice(0, cut)),
            { ...line(text.slice(cut)), anchorId: "rest" },
            { ...line(text), anchorId: "copy" },
          ],
          [line(`Held ${text}`)],
          [other, own],
        ];
        for (const pieces of edits) {
          expect(
            placeReaderMarks([mark], pieces).orphaned.map(
              (entry) => entry.mark,
            ),
          ).toEqual([mark]);
        }
        expect(placeReaderMarks([mark], [line("Other"), own]).placed).toEqual([
          { ...mark, blockAnchorId: own.anchorId },
        ]);
      },
    ),
  );
});

test("a long line can still follow its only surviving copy", () => {
  const text = "Dismissed Appeal Dismissed Dismissed";
  expect(
    createReaderTextQuoteLocator([line(`${text} upheld`)])(whole(text)).status,
  ).toBe("placed");
});

// Main's search for spans starting on a non-space character. The matching
// stored start wins under prefer-stored, otherwise context must select one hit.
const originalPlacement = (
  pieces: ReaderTextPiece[],
  mark: ReaderTextQuoteSelector,
  policy: "prefer-stored" | "require-unique",
): ReaderTextQuotePlacement => {
  const stream = pieces.map(({ text }) => readerTextQuoteKey(text)).join("");
  const prefix = readerTextQuoteKey(mark.quotePrefix);
  const suffix = readerTextQuoteKey(mark.quoteSuffix);
  let offset = 0;
  const matches = [];
  for (const { anchorId, text } of pieces) {
    for (const span of readerTextQuoteOccurrences(text, mark.quote)) {
      const start =
        offset + readerTextQuoteKey(text.slice(0, span.startOffset)).length;
      const end = start + readerTextQuoteKey(mark.quote).length;
      if (
        stream.slice(0, start).endsWith(prefix) &&
        stream.slice(end).startsWith(suffix)
      ) {
        const match = {
          status: "placed",
          blockAnchorId: anchorId,
          ...span,
        } as const;
        if (
          policy === "prefer-stored" &&
          anchorId === mark.blockAnchorId &&
          span.startOffset === mark.startOffset
        ) {
          return match;
        }
        matches.push(match);
      }
    }
    offset += readerTextQuoteKey(text).length;
  }
  const [only, ...others] = matches;
  if (!only) {
    return { status: "orphaned", reason: "quote_not_found" };
  }
  return others.length === 0
    ? only
    : { status: "orphaned", reason: "quote_ambiguous" };
};

test("a mark with any stored context gets exactly main's answer", async () => {
  const context = fc.oneof(
    fc.string(),
    fc.constantFrom("", " ", "\n", "paid", "in "),
  );
  await assertProperty(
    "a mark with any stored context gets exactly main's answer",
    fc.property(
      context,
      context,
      fc.constantFrom("rent", "paid", "costs due", "判決", "a".repeat(32)),
      (quotePrefix, quoteSuffix, quote) => {
        fc.pre(quotePrefix !== "" || quoteSuffix !== "");
        const text = quotePrefix + quote + quoteSuffix;
        const mark = {
          ...whole(quote, summary),
          startOffset: quotePrefix.length,
          endOffset: quotePrefix.length + quote.length,
          quotePrefix,
          quoteSuffix,
        };
        const stored = {
          ...line(text, "supplement-summary"),
          anchorId: summary,
        };
        for (const pieces of [
          [line(text)],
          [line(quote)],
          [line(text), stored],
          [line("different"), stored],
          [
            line(quotePrefix),
            { ...line(quote + quoteSuffix), anchorId: "rest" },
          ],
          [line(text), { ...line(text), anchorId: "other" }],
        ]) {
          for (const policy of ["prefer-stored", "require-unique"] as const) {
            expect(createReaderTextQuoteLocator(pieces, policy)(mark)).toEqual(
              originalPlacement(pieces, mark, policy),
            );
          }
        }
      },
    ),
  );
});
