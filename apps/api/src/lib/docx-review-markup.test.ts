import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  acceptedWordingOfMarkedText,
  docxReviewMarkupToSearchText,
  MARKED_TEXT_MAX_CHARS,
} from "@/api/lib/docx-review-markup";
import { MARKED_DOCX_TEXT } from "@/api/tests/helpers/marked-docx-text";

const REVIEW_TAGS = ["review-insert", "review-delete", "review-comment"];

const isOpenerAt = (text: string, index: number, tag: string): boolean =>
  text.startsWith(`<${tag}`, index) &&
  /^[\s>]/u.test(text.slice(index + tag.length + 1));

const findOpenerAt = (text: string, index: number): string | undefined =>
  REVIEW_TAGS.find((tag) => isOpenerAt(text, index, tag));

/** Where the content of a mark ends, or -1 when nothing closes it. */
const findCloser = (text: string, from: number, tag: string): number => {
  let depth = 1;
  for (let index = from; index < text.length; index += 1) {
    if (text.startsWith(`</${tag}>`, index)) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    } else if (isOpenerAt(text, index, tag)) {
      depth += 1;
      index = text.indexOf(">", index);
      if (index === -1) {
        return -1;
      }
    }
  }
  return -1;
};

/** Reads each mark from its own opener on, one character at a time. */
const stripMarksByCharacter = (text: string): string => {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const tag = findOpenerAt(text, index);
    const contentStart = text.indexOf(">", index) + 1;
    const contentEnd =
      tag === undefined || contentStart === 0
        ? -1
        : findCloser(text, contentStart, tag);
    if (tag === undefined || contentEnd === -1) {
      out += text.charAt(index);
      index += 1;
      continue;
    }
    out += ` ${stripMarksByCharacter(text.slice(contentStart, contentEnd))} `;
    index = contentEnd + `</${tag}>`.length;
  }
  return out;
};

/** Joins the words of a text; punctuation stays at the word before it. */
const joinWords = (text: string): string => {
  const [first = "", ...rest] = text.trim().split(/\s+/u);
  let out = first;
  for (const word of rest) {
    const spoken = word.replace(/^[,.;:!?]+/u, "");
    out += word.slice(0, word.length - spoken.length);
    if (spoken.length > 0) {
      out += ` ${spoken}`;
    }
  }
  return out;
};

type Piece =
  | { type: "text"; text: string }
  | { type: "mark"; tag: string; attributes: string; content: Piece[] };

/** Writes a piece as extraction did: a tag in the document's words is escaped. */
const writeMarked = (piece: Piece): string =>
  piece.type === "text"
    ? piece.text.replaceAll(
        /<(?=\/?review-(?:insert|delete|comment)[\s>])/gu,
        "&lt;",
      )
    : `<${piece.tag}${piece.attributes}>${piece.content.map(writeMarked).join("")}</${piece.tag}>`;

const acceptedWords = (piece: Piece): string => {
  if (piece.type === "text") {
    return piece.text;
  }
  return piece.tag === "review-insert"
    ? piece.content.map(acceptedWords).join("")
    : "";
};

const textArb = fc
  .constantFrom(
    ...["ten", "twelve", " ", "\n", "Žaloba", "📄", "5 < 10 > 3", "AT&T"],
    ...["<review-delete>", "</review-insert>", "<review-inserted>", "&"],
  )
  .map((text): Piece => ({ type: "text", text }));

const piecesArb = fc.array(
  fc.letrec<{ piece: Piece }>((tie) => ({
    piece: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      textArb,
      fc.record({
        type: fc.constant("mark" as const),
        tag: fc.constantFrom(...REVIEW_TAGS),
        attributes: fc.constantFrom("", ' author="A &lt;b&gt;"'),
        content: fc.array(tie("piece"), { maxLength: 4 }),
      }),
    ),
  })).piece,
  { maxLength: 8 },
);

const FILLER = "x".repeat(MARKED_TEXT_MAX_CHARS);

/** A text the writer cut right after `end`. */
const cutAtLimit = (end: string): string => FILLER.slice(end.length) + end;

describe("acceptedWordingOfMarkedText", () => {
  test.each([
    {
      name: "a replaced word and a comment",
      stored: MARKED_DOCX_TEXT.stored,
      accepted: MARKED_DOCX_TEXT.accepted,
    },
    {
      name: "a deletion and a comment inside an insertion",
      stored:
        "<review-insert>within <review-delete>ten</review-delete>twelve<review-comment>why?</review-comment> days</review-insert>",
      accepted: "within twelve days",
    },
    {
      name: "an insertion inside a deletion",
      stored:
        "Rent<review-delete> of <review-insert>ten</review-insert> crowns</review-delete> is due",
      accepted: "Rent is due",
    },
    {
      name: "tags that are words of the document",
      stored:
        "The tag &lt;review-delete>ten&lt;/review-delete> &amp; &lt;b> stay",
      accepted: "The tag <review-delete>ten</review-delete> &amp; &lt;b> stay",
    },
    {
      name: "an open tag in a text that was not cut",
      stored: "Pay <review-delete>ten of twelve instalments",
      accepted: "Pay <review-delete>ten of twelve instalments",
    },
    {
      name: "a deletion that closes outside the insertion it starts in",
      stored:
        "<review-insert>a<review-delete>b</review-insert>c</review-delete>",
      accepted: "a<review-delete>bc</review-delete>",
    },
  ])("reads $name", ({ stored, accepted }) => {
    expect(acceptedWordingOfMarkedText(stored)).toBe(accepted);
  });

  test.each([
    {
      name: "a cut inside a deletion drops the struck words up to the cut",
      stored: 'Pay <review-delete author="Author A">ten of twelve',
      accepted: "Pay ",
    },
    {
      name: "a cut inside a comment drops its words up to the cut",
      stored: 'Pay twelve<review-comment author="Reviewer">confirm gross',
      accepted: "Pay twelve",
    },
    {
      name: "a cut inside an insertion keeps its words without the tag",
      stored: 'Pay <review-insert author="Author B">twelve inst',
      accepted: "Pay twelve inst",
    },
    {
      name: "a cut inside a deletion in an insertion drops only the deletion",
      stored: "Pay <review-insert>twelve <review-delete>ten",
      accepted: "Pay twelve ",
    },
    {
      name: "a cut inside a tag drops the rest of that tag",
      stored: 'Pay twelve<review-delete author="Auth',
      accepted: "Pay twelve",
    },
    {
      name: "a tag in the words of the document never counts as open",
      stored: "The tag &lt;review-delete> marks what was struck",
      accepted: "The tag <review-delete> marks what was struck",
    },
  ])("$name", ({ stored, accepted }) => {
    expect(acceptedWordingOfMarkedText(cutAtLimit(stored))).toBe(
      FILLER.slice(stored.length) + accepted,
    );
  });

  test.each([
    {
      name: "one end for all of them",
      text: `${"<review-insert ".repeat(33_333)}aaaa>`,
      keeps: false,
    },
    {
      name: "no end at all",
      text: `${"<review-insert ".repeat(33_200)}${"words ".repeat(334)}`,
      keeps: true,
    },
  ])("reads thousands of tag starts with $name once", ({ text, keeps }) => {
    expect(text.length).toBeGreaterThanOrEqual(MARKED_TEXT_MAX_CHARS);
    // Reading on to the end of the text from each start runs past the limit.
    expect(acceptedWordingOfMarkedText(text) === (keeps ? text : "")).toBe(
      true,
    );
  });

  test("marks at any depth leave exactly the words that are not deleted or comments", async () => {
    await assertProperty(
      "marks at any depth leave exactly the words that are not deleted or comments",
      fc.property(piecesArb, (pieces) => {
        expect(
          acceptedWordingOfMarkedText(pieces.map(writeMarked).join("")),
        ).toBe(pieces.map(acceptedWords).join(""));
      }),
      { numRuns: 1000 },
    );
  });

  test("a cut at any place shows no word the whole text would not show", async () => {
    await assertProperty(
      "a cut at any place shows no word the whole text would not show",
      fc.property(piecesArb, fc.nat(), (pieces, place) => {
        const whole = pieces.map(writeMarked).join("");
        const stored = whole.slice(0, place % (whole.length + 1));
        const shown = acceptedWordingOfMarkedText(cutAtLimit(stored)).slice(
          MARKED_TEXT_MAX_CHARS - stored.length,
        );
        // The cut may split an escape or a tag in the last few characters.
        const words = shown.replace(/[<&][^\s<&]*$/u, "");
        const accepted = pieces.map(acceptedWords).join("");
        // Compared by code unit: the cut may split a character too.
        expect(accepted.startsWith(words)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });
});

describe("docxReviewMarkupToSearchText", () => {
  test.each([
    {
      name: "marks with who made them and when",
      markup:
        'Pay <review-delete author="Author A" initials="AA" date="2026-05-07">ten</review-delete><review-insert author="Author B" initials="AB" date="2026-05-08">twelve</review-insert> instalments <review-comment author="Reviewer" initials="RV" date="2026-05-09" status="open" thread="root">confirm tax gross-up</review-comment>.',
      searchText: "Pay ten twelve instalments confirm tax gross-up.",
    },
    {
      name: "a mark between words with punctuation inside",
      markup:
        "Section 1.2 references U.S.A. rules <review-comment>check v3.4.5</review-comment> .",
      searchText: "Section 1.2 references U.S.A. rules check v3.4.5.",
    },
    {
      name: "a comment inside an insertion",
      markup:
        '<review-insert><review-comment author="Reviewer">check point comment</review-comment>inserted text</review-insert>',
      searchText: "check point comment inserted text",
    },
    {
      name: "an insertion inside an insertion",
      markup:
        "<review-insert>outer <review-insert>inner</review-insert> tail</review-insert>",
      searchText: "outer inner tail",
    },
    {
      name: "escaped tags that are words of the document",
      markup:
        "<review-insert>&lt;/review-insert>&lt;review-delete>current clause&lt;/review-delete></review-insert>",
      searchText:
        "</review-insert><review-delete>current clause</review-delete>",
    },
    {
      name: "an escaped tag that never closes",
      markup: "<review-insert>safe &lt;review-insert dangling</review-insert>",
      searchText: "safe <review-insert dangling",
    },
    {
      name: "a word that only looks like a tag",
      markup: "<review-insert>safe <review-inserted> token</review-insert>",
      searchText: "safe <review-inserted> token",
    },
    {
      name: "ordinary angle brackets and ampersands",
      markup: "<review-insert>AT&T covenant: 5 < 10 > 3</review-insert>",
      searchText: "AT&T covenant: 5 < 10 > 3",
    },
  ])("reads the words of $name", ({ markup, searchText }) => {
    expect(docxReviewMarkupToSearchText(markup)).toBe(searchText);
  });

  test.each([
    {
      name: "a mark that ends outside the mark it starts in",
      markup:
        "<review-insert>a<review-delete>b</review-insert>c</review-delete>",
      searchText: "a<review-delete>b c</review-delete>",
    },
    {
      name: "a mark that starts inside the opening tag of another",
      markup:
        "<review-insert <review-delete>>a</review-delete>b</review-insert>",
      searchText: ">a</review-delete>b",
    },
  ])("keeps the tags of $name as text", ({ markup, searchText }) => {
    expect(docxReviewMarkupToSearchText(markup)).toBe(searchText);
  });

  test("search text of any mix of marks and spacing reads as one character at a time does", async () => {
    const pieceArb = fc.constantFrom(
      ...REVIEW_TAGS.flatMap((tag) => [
        `<${tag}>`,
        `<${tag} author="A">`,
        `</${tag}>`,
        `<${tag} <review-delete>`,
        `<${tag}`,
      ]),
      "<review-inserted>",
      "&lt;review-insert>",
      "&amp;lt;",
      "&quot;",
      ...[" ", "\n", "\t", "\u00A0", "\uFEFF", "\r\n"],
      ...[",", ".", ";", ":", "!", "?"],
      ...["word", "Žaloba", "📄", "\uD83D", "\u0000", "<", ">", "&"],
    );
    await assertProperty(
      "search text of any mix of marks and spacing reads as one character at a time does",
      fc.property(fc.array(pieceArb, { maxLength: 30 }), (pieces) => {
        const text = pieces.join("");
        const stripped = stripMarksByCharacter(text)
          .replaceAll("&quot;", '"')
          .replaceAll("&gt;", ">")
          .replaceAll("&lt;", "<")
          .replaceAll("&amp;", "&");
        expect(docxReviewMarkupToSearchText(text)).toBe(joinWords(stripped));
      }),
      { numRuns: 1000 },
    );
  });
});
