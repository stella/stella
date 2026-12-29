import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { pushEach } from "@stll/collections";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import { type MarkdownBook, readMarkdownBook } from "./markdown-book";

const READER = "https://reader.example";

const read = (source: string): MarkdownBook => {
  const book = readMarkdownBook(
    new TextEncoder().encode(source),
    new Set([READER]),
  );
  return Result.isOk(book) ? book.value : panic(book.error.message);
};

const textsOf = (blocks: readonly Block[]) =>
  blocks.map(({ plainText }) => plainText);

/** Every link with the text the reader shows under it. */
const shownLinks = ({ blocks, notes, links }: MarkdownBook) => {
  const pieces = new Map(
    [...blocks, ...notes.flatMap((note) => note.blocks)]
      .flatMap(readerAnchorPiecesOf)
      .map(({ anchorId, text }) => [anchorId, text]),
  );
  return links.map(({ blockAnchorId, startOffset, endOffset, text }) => {
    const shown = pieces.get(blockAnchorId)?.slice(startOffset, endOffset);
    expect(shown).toBe(text);
    return shown;
  });
};

const ACT = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";

describe("a Markdown book", () => {
  test("keeps its text and structure", () => {
    const book = read(
      [
        "# První část",
        "",
        "Text s **důrazem**,",
        "který pokračuje.[^a]",
        "",
        "1. První",
        "2. Druhý",
        "   - Vnořený",
        "",
        "> Citace",
        "",
        "| Lhůta | Dny |",
        "| --- | --- |",
        "| Odvolání | 15 |",
        "",
        "<!-- poznámka autora -->",
        "",
        '<div onclick="x()">Slova <b>z HTML</b></div>',
        "",
        "![Schéma](https://images.example/a.png)",
        "",
        "[^a]: Text poznámky.",
        "[^b]: Nepoužitá.",
      ].join("\n"),
    );
    expect(
      book.blocks.map((block) => [
        block.type === "heading" ? `h${String(block.level)}` : block.type,
        block.plainText,
      ]),
    ).toEqual([
      ["h1", "První část"],
      ["paragraph", "Text s důrazem, který pokračuje.[1]"],
      ["paragraph", "1. První"],
      ["paragraph", "2. Druhý"],
      ["paragraph", "• Vnořený"],
      ["paragraph", "Citace"],
      ["table", "Lhůta\tDny\nOdvolání\t15"],
      ["paragraph", "Slova z HTML"],
      ["paragraph", "Schéma"],
    ]);
    expect(
      book.notes.map(({ label, blocks }) => [label, textsOf(blocks)]),
    ).toEqual([["1", ["Text poznámky."]]]);
    expect(book.unusedNotes).toBe(1);
  });

  test("keeps every stated link with the line it stands on", () => {
    const book = read(
      [
        "---",
        "title: Vzorový komentář",
        "references:",
        `  - {id: vz, type: legislation, title: Vzorový zákon, URL: "${ACT}"}`,
        "---",
        `## [§ 13](${ACT}#par_13) Lhůta`,
        "",
        "Viz [@vz, § 13 odst. 1] a také",
        `[druhý odstavec](${ACT}#par_13-odst_2), [@chybi, § 2].`,
        "",
        "| Kde |",
        "| --- |",
        "| [rozsudek](ecli:ECLI:EU:C:2090:317) |",
        "",
        "Text[^p] a [stránka](https://example.com/), [ref][r].",
        "",
        `[^p]: Srov. <${ACT}>.`,
        "",
        `[r]: ${ACT}#par_14`,
      ].join("\n"),
    );
    expect(shownLinks(book)).toEqual([
      "§ 13",
      "Vzorový zákon, § 13 odst. 1",
      "druhý odstavec",
      "@chybi, § 2",
      "rozsudek",
      "ref",
      ACT,
    ]);
    expect(book.links.map(({ line }) => line)).toEqual([
      6, 8, 9, 9, 13, 15, 17,
    ]);
    expect(book.links.map(({ target }) => target)).toEqual([
      { type: "address", address: `${ACT}#par_13` },
      {
        type: "reference",
        key: "vz",
        address: ACT,
        locator: "§ 13 odst. 1",
      },
      { type: "address", address: `${ACT}#par_13-odst_2` },
      { type: "unlisted_reference", key: "chybi" },
      { type: "address", address: "ecli:ECLI:EU:C:2090:317" },
      { type: "address", address: `${ACT}#par_14` },
      { type: "address", address: ACT },
    ]);
    expect(textsOf(book.blocks)[1]).toBe(
      "Viz (Vzorový zákon, § 13 odst. 1) a také druhý odstavec, [@chybi, § 2].",
    );
  });

  test("a wrapped paragraph gives each key its own line", () => {
    const book = read(
      ["První řádek", "druhý [@a, § 1]", "třetí [@b, § 2] a [@c, § 3]"].join(
        "\n",
      ),
    );
    expect(book.links.map(({ line }) => line)).toEqual([2, 3, 3]);
  });

  test("a link holds what stands in its label", () => {
    const book = read(`Viz [zákon [@a, § 1]](${ACT}).`);
    expect(book.links.map(({ target }) => target)).toEqual([
      { type: "address", address: ACT },
    ]);
  });

  test("a mail address is no citation and no script is a link", () => {
    const book = read(
      "Napište [autor@example.com] nebo [sem](data:text/html,x).",
    );
    expect(book.links).toEqual([]);
    expect(JSON.stringify(book.blocks)).not.toContain("data:text");
  });

  test("the opening text leaves out what is set as code", () => {
    const { openingText } = read(
      `# Kniha \`A\`\n\nText \`§ 1 zákona č. 12/2090 Sb.\` dál.\n\n\`\`\`\n§ 2 zákona č. 12/2090 Sb.\n\`\`\`\n\n> - \`§ 3\` konec.\n`,
    );
    expect(openingText).not.toContain("§");
    for (const kept of ["# Kniha `A`", "Text  dál.", "> -  konec."]) {
      expect(openingText).toContain(kept);
    }
  });

  test("a file with nothing but front matter is refused", () => {
    for (const source of [
      "---\ntitle: Kniha\n---\n",
      "[a]: https://example.org",
    ]) {
      expect(
        readMarkdownBook(new TextEncoder().encode(source), new Set()).isErr(),
      ).toBe(true);
    }
  });

  test("text nested past any book is refused, not read", () => {
    expect(
      Result.isError(
        readMarkdownBook(
          new TextEncoder().encode(`${">".repeat(200)} a`),
          new Set(),
        ),
      ),
    ).toBe(true);
  });
});

const word = fc.constantFrom(
  "lhůta",
  "soud",
  "§ 5",
  "**smlouva**",
  "`kód`",
  "a_b",
  "[text]",
);
const sentence = fc
  .array(word, { minLength: 1, maxLength: 12 })
  .map((words) => words.join(" "));
const blockText = fc.oneof(
  sentence,
  sentence.map((text) => `## ${text}`),
  fc
    .array(sentence, { minLength: 1, maxLength: 3 })
    .map((items) => items.map((item) => `- ${item}`).join("\n")),
  sentence.map((text) => `| Sloupec |\n| --- |\n| ${text} |`),
  sentence.map((text) => `\`\`\`\n${text}\n\n# ${text}\n\`\`\``),
  sentence.map((text) => `<!-- ${text}\n\n# ${text} -->`),
  sentence.map((text) => `Text[^n] ${text}`),
);

type Stated = { label: string; address: string };
const stated = fc.record({
  label: fc.constantFrom("§ 7", "tento zákon", "rozsudek"),
  address: fc.constantFrom(
    ACT,
    `${ACT}#par_7`,
    `${ACT}/2091-01-01#par_7`,
    "ecli:ECLI:EU:C:2090:317",
    "https://www.e-sbirka.cz/nic",
  ),
});
type BookPart = { text: string; links: Stated[] };
const part = fc.record({
  text: blockText,
  links: fc.array(stated, { maxLength: 3 }),
});
const bookSource = (
  parts: readonly BookPart[],
  linkOf: (link: Stated) => string,
): string =>
  [
    // A book of comments alone is refused, for it has no text.
    "Úvod.",
    ...parts.flatMap(({ text, links }) => [
      text,
      ...links.map((link) => `Věta ${linkOf(link)} končí.`),
    ]),
    "[^n]: Poznámka.",
  ].join("\n\n");

// Every stated link is kept, and taking them all out changes no text.
test("library.markdown-book.stated-links", async () => {
  await assertProperty(
    "library.markdown-book.stated-links",
    fc.property(
      fc.array(part, { minLength: 1, maxLength: 12 }),
      // Long enough at times to be read in several pieces.
      fc.constantFrom(1, 40),
      (parts, copies) => {
        const long: BookPart[] = [];
        for (let copy = 0; copy < copies; copy += 1) {
          pushEach(long, parts);
        }
        const book = read(
          bookSource(long, ({ label, address }) => `[${label}](${address})`),
        );
        const expected = long.flatMap(({ links }) => links);
        expect(shownLinks(book)).toEqual(expected.map(({ label }) => label));
        expect(book.links.map(({ target }) => target)).toEqual(
          expected.map(({ address }) => ({ type: "address", address })),
        );
        const plain = read(bookSource(long, ({ label }) => label));
        expect({ blocks: book.blocks, notes: book.notes }).toEqual({
          blocks: plain.blocks,
          notes: plain.notes,
        });
      },
    ),
  );
});
