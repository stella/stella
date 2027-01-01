import { panic } from "better-result";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { parseRisDecisionXml as uncheckedParseRisDecisionXml } from "@stll/case-law-parsers/at-ris";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import type {
  Block,
  DocumentAst,
  ParagraphBlock,
} from "@stll/legal-ast/document-ast";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";

import {
  caseLawNoteCallProjectionChanges,
  chunkDocument,
  chunkLegislationDocument,
  formatHeadingPath,
  LEGISLATION_PASSAGE_TEXT_MAX_BYTES,
} from "@/api/lib/corpus-index/chunking";

const parseRisDecisionXml = guardParser(uncheckedParseRisDecisionXml);

afterEach(() => {
  mock.restore();
});

/**
 * The chunker's contract is an equality, not a heuristic: whatever it does
 * with sizing, the passages it emits must reproduce the document. These tests
 * therefore assert the equality over generated documents of varying shape,
 * plus the edges where the rule bends (oversized block, no AST, no content).
 */

const SEPARATOR = "\n\n";

const paragraph = (index: number, plainText: string): ParagraphBlock => ({
  id: `p${index}`,
  anchorId: `p${index}-anchor`,
  type: "paragraph",
  inlines: [],
  plainText,
});

const heading = (
  index: number,
  level: 1 | 2 | 3,
  plainText: string,
): Block => ({
  id: `h${index}`,
  anchorId: `h${index}-anchor`,
  type: "heading",
  level,
  inlines: [],
  plainText,
});

const astOf = (blocks: Block[]): DocumentAst => ({
  version: 1,
  source: { system: "test", documentId: "d", webUrl: "", printUrl: "" },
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

test("rendering a note label at a passage boundary keeps its anchor and order", () => {
  const text = "word ".repeat(317);
  const body: Block = {
    ...paragraph(1, `${text}20315`),
    inlines: [
      { type: "text", text: `${text}2031` },
      {
        type: "link",
        href: "#p3-anchor",
        children: [{ type: "text", text: "5" }],
      },
    ],
  };
  const following = paragraph(2, "Next text");
  const note: Block = {
    ...paragraph(3, "See the file."),
    note: { type: "footnote", label: "5", noteId: "5" },
  };
  const legacy = chunkDocument({
    ast: astOf([body, following, paragraph(3, note.plainText)]),
    fallbackText: "",
  });
  const projected = chunkDocument({
    ast: astOf([body, following, note]),
    fallbackText: "",
  });
  expect(projected.map(({ anchorId, seq }) => [anchorId, seq])).toEqual(
    legacy.map(({ anchorId, seq }) => [anchorId, seq]),
  );
  expect(projected[0]?.text).toEndWith("2031[5]\n\nNext text");
});

test("a note call refreshes only decisions whose indexed passage changes", () => {
  const note: ParagraphBlock = {
    ...paragraph(2, "See the file."),
    note: { type: "footnote", label: "5", noteId: "5" },
  };
  const linked = (
    storedText: string,
    textBeforeLink: string,
    linkText: string,
    href = "#p2-anchor",
  ): ParagraphBlock => ({
    ...paragraph(1, storedText),
    inlines: [
      { type: "text", text: textBeforeLink },
      { type: "link", href, children: [{ type: "text", text: linkText }] },
    ],
  });

  const bodyWithCall = linked("17. 4. 20315", "17. 4. 2031", "5");
  expect(caseLawNoteCallProjectionChanges(astOf([bodyWithCall, note]))).toBe(
    true,
  );
  for (const body of [
    paragraph(1, "A note follows."),
    linked("17. 4. 2031[5]", "17. 4. 2031", "[5]"),
    linked("The court says see note 5", "The court says ", "see note 5"),
    linked("17. 4. 20315", "17. 4. 2031", "5", "#p3-anchor"),
    linked("At 4²[5]", "At 4^2", "[5]"),
  ]) {
    expect(caseLawNoteCallProjectionChanges(astOf([body, note]))).toBe(false);
  }
  expect(caseLawNoteCallProjectionChanges(astOf([bodyWithCall]))).toBe(false);
});

/**
 * Deterministic pseudo-random generator: the shapes below have to be
 * reproducible when a case fails, and a seeded LCG is cheaper than a property
 * framework for the two dimensions that matter (block count, block length).
 */
const lcg = (seed: number) => {
  let state = seed;
  return (bound: number): number => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state % bound;
  };
};

const HEADING_LEVELS = [1, 2, 3] as const;

const generateBlocks = (seed: number): Block[] => {
  const random = lcg(seed);
  const count = 1 + random(40);
  const blocks: Block[] = [];
  for (let index = 0; index < count; index += 1) {
    const words = 1 + random(600);
    const body = `b${index} ${"lorem ".repeat(words).trim()}`;
    blocks.push(
      random(5) === 0
        ? heading(
            index,
            HEADING_LEVELS[random(HEADING_LEVELS.length)] ?? 1,
            `Section ${index}`,
          )
        : paragraph(index, body),
    );
  }
  return blocks;
};

const nonBlank = (blocks: readonly Block[]): Block[] =>
  blocks.filter((block) => block.plainText.trim().length > 0);

test("each edition chunks independently with one continuous passage sequence", () => {
  for (const primary of [
    [paragraph(0, " ")],
    [heading(0, 1, "Order"), paragraph(1, "The motion is denied.")],
  ]) {
    const editions = [
      [paragraph(2, "Costs awarded."), heading(3, 2, "Mandate")],
      [paragraph(4, "Judgment affirmed.")],
    ];
    const ast = astOf(primary);
    ast.furtherEditions = editions.map((blocks, index) => ({
      sourceRowId: String(index + 22),
      blocks,
    }));
    const separate = [primary, ...editions].flatMap((blocks, index) =>
      chunkDocument({ ast: astOf(blocks), fallbackText: "" }).map((chunk) => ({
        ...chunk,
        ...(index > 0 && { otherEdition: true as const }),
      })),
    );
    expect(chunkDocument({ ast, fallbackText: "" })).toEqual(
      separate.map((chunk, seq) => ({ ...chunk, seq })),
    );
  }
});

const legislationChunks = (
  fallbackText: string,
  ast: DocumentAst | null = null,
) => chunkLegislationDocument({ ast, fallbackText });

const expectLegislationBudget = (texts: readonly string[]) => {
  for (const text of texts) {
    expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(
      LEGISLATION_PASSAGE_TEXT_MAX_BYTES,
    );
  }
};

describe("chunkLegislationDocument preserves and bounds legislation", () => {
  test("passages concatenate to the exact source and remain deterministic", () => {
    const source = `${"Začátek zákona.\n\n".repeat(45_000)}${"Konec zákona.\n".repeat(45_000)}`;

    const first = legislationChunks(source);
    const second = legislationChunks(source);
    const texts = first.map(({ text }) => text);

    expect(texts.join("")).toBe(source);
    expect(second).toEqual(first);
    expectLegislationBudget(texts);
  });

  test("cuts multibyte text on UTF-8 boundaries within the byte budget", () => {
    const source = "ž".repeat(LEGISLATION_PASSAGE_TEXT_MAX_BYTES + 17);
    const chunks = legislationChunks(source);

    expect(chunks.map(({ text }) => text).join("")).toBe(source);
    expect(chunks.length).toBeGreaterThan(1);
    expectLegislationBudget(chunks.map(({ text }) => text));
  });

  test("prefers the shallowest eligible AST heading boundary", () => {
    const opening = "úvodní text ".repeat(50_000);
    const nestedHeading = "Pododdíl";
    const nestedBody = "obsah ".repeat(20_000);
    const shallowHeading = "Hlava druhá";
    const finalBody = "ustanovení ".repeat(50_000);
    const source = [
      opening,
      nestedHeading,
      nestedBody,
      shallowHeading,
      finalBody,
    ].join("\n\n");
    const ast = astOf([
      paragraph(0, opening),
      heading(1, 3, nestedHeading),
      paragraph(2, nestedBody),
      heading(3, 1, shallowHeading),
      paragraph(4, finalBody),
    ]);

    const chunks = legislationChunks(source, ast);

    expect(chunks.map(({ text }) => text).join("")).toBe(source);
    expect(chunks.at(0)?.text).toBe(
      source.slice(0, source.indexOf(shallowHeading)),
    );
    expect(chunks.at(1)?.headingPath).toEqual([shallowHeading]);
    expectLegislationBudget(chunks.map(({ text }) => text));
  });

  test("splits a flat oversized table block without losing text", () => {
    const tableText = `${"\u00a7 1\tPravidlo právního předpisu\n".repeat(40_000)}${"závěrečné ustanovení ".repeat(20_000)}`;
    const table = {
      id: "table-1",
      anchorId: "table-1",
      type: "table",
      rows: [],
      plainText: tableText,
    } satisfies Block;
    const ast = astOf([table]);

    const chunks = legislationChunks(tableText, ast);

    expect(chunks.map(({ text }) => text).join("")).toBe(tableText);
    expect(chunks.length).toBeGreaterThan(1);
    expectLegislationBudget(chunks.map(({ text }) => text));
  });

  test("uses paragraph boundaries when no AST is available", () => {
    const source = `${"první odstavec zákona ".repeat(30_000)}\n\n${"druhý odstavec zákona ".repeat(30_000)}`;

    const chunks = legislationChunks(source);

    expect(chunks.map(({ text }) => text).join("")).toBe(source);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every(({ anchorId }) => anchorId === null)).toBe(true);
    expectLegislationBudget(chunks.map(({ text }) => text));
  });

  test("streams dense fallback boundaries within a linear byte-measurement work budget", () => {
    const source = "x\n\n".repeat(4 * 1024 * 1024);
    // Each chunk's binary search examines at most 21 bounded windows; boundary
    // measurements must advance through disjoint spans instead of rereading prefixes.
    const maxMeasuredCodeUnits = source.length * 32;
    const byteLength = Buffer.byteLength;
    let measuredCodeUnits = 0;
    const measurements = spyOn(Buffer, "byteLength");
    measurements.mockImplementation((value, encoding) => {
      // Millions of boundaries need counters, not retained mock call arguments.
      measurements.mockClear();
      if (typeof value === "string") {
        measuredCodeUnits += value.length;
      }
      if (measuredCodeUnits > maxMeasuredCodeUnits) {
        panic("Chunking exceeded its byte-measurement work budget");
      }
      return byteLength(value, encoding);
    });
    const chunks = (() => {
      try {
        return legislationChunks(source);
      } finally {
        measurements.mockRestore();
      }
    })();
    const texts = chunks.map(({ text }) => text);

    expect(measuredCodeUnits).toBeGreaterThanOrEqual(source.length);
    expect(measuredCodeUnits).toBeLessThanOrEqual(maxMeasuredCodeUnits);
    expect(texts.join("")).toBe(source);
    expect(chunks.length).toBeGreaterThan(8);
    expectLegislationBudget(texts);
  });
});

describe("a printed table row of blank cells", () => {
  const row = (...cells: string[]) =>
    `<tr>${cells
      .map(
        (cell) =>
          `<td style="border:solid windowtext 0.5pt"><absatz typ="tabtext" ct="text">${cell}</absatz></td>`,
      )
      .join("")}</tr>`;
  const BLANK = row("<nbsp/>", "<nbsp/>");
  const HEAD = row("Land", "Zahl");
  const DATA = row("Kroatien", "460");
  const readings = (...rows: string[]) => {
    const { documentAst, fulltext, sections } = parseRisDecisionXml({
      caseNumber: "1 A 1/20",
      court: "Gericht",
      decisionDate: undefined,
      decisionType: undefined,
      ecli: undefined,
      sourceUrl: undefined,
      sourceDocumentId: "test",
      xml: `<risdok><nutzdaten><abschnitt><ueberschrift>Entscheidungsgründe</ueberschrift><absatz ct="text">Davor steht ein Satz.</absatz><table>${rows.join("")}</table><absatz ct="text">Danach steht ein Satz.</absatz></abschnitt></nutzdaten></risdok>`,
    }).unwrap();
    const printed = (text: string) =>
      text
        .split("\n")
        .filter((line) => line.trim() !== "")
        .join("\n");
    return {
      table: documentAst.blocks.flatMap((block) =>
        block.type === "table" ? [block.rows.length] : [],
      ),
      blocks: documentAst.blocks.map(({ anchorId, type }) => [type, anchorId]),
      sections: sectionsFromAst(documentAst.blocks).map((section) => ({
        ...section,
        text: printed(section.text),
      })),
      fields: Object.entries(sections).map(([name, text]) => [
        name,
        printed(text),
      ]),
      passages: chunkDocument({ ast: documentAst, fallbackText: "" }).map(
        ({ anchorId, text }) => [anchorId, printed(text)],
      ),
      sentences: Array.from(
        new Intl.Segmenter("und", { granularity: "sentence" }).segment(
          fulltext,
        ),
        ({ segment }) => segment.trim(),
      ).filter((sentence) => sentence !== ""),
    };
  };

  test.each([
    ["first", [BLANK, HEAD, DATA]],
    ["between two rows", [HEAD, BLANK, DATA]],
    ["last", [HEAD, DATA, BLANK]],
  ])(
    "stays in the table and adds no paragraph, sentence or section: %s",
    (_place, rows) => {
      const plain = readings(HEAD, DATA);
      expect(plain.passages).toHaveLength(1);
      expect(plain.sentences).toHaveLength(5);
      expect(readings(...rows)).toEqual({ ...plain, table: [3] });
    },
  );
});

describe("chunkDocument preserves the document", () => {
  test("concatenated passages reproduce the block text exactly, for any shape", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const blocks = generateBlocks(seed);
      const chunks = chunkDocument({
        ast: astOf(blocks),
        fallbackText: "unused",
      });

      // No text lost, no text indexed twice, order preserved. One equality
      // covers all three, and does not care what the separator is.
      expect(chunks.map((chunk) => chunk.text).join(SEPARATOR)).toBe(
        nonBlank(blocks)
          .map((block) => block.plainText)
          .join(SEPARATOR),
      );
    }
  });

  test("seq is dense and 0-based, for any shape", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const chunks = chunkDocument({
        ast: astOf(generateBlocks(seed)),
        fallbackText: "unused",
      });
      expect(chunks.map((chunk) => chunk.seq)).toEqual(
        chunks.map((_, index) => index),
      );
    }
  });

  test("every passage anchors to its own first block", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const blocks = nonBlank(generateBlocks(seed));
      const chunks = chunkDocument({
        ast: astOf(blocks),
        fallbackText: "unused",
      });
      const anchors = new Set(blocks.map((block) => block.anchorId));
      for (const chunk of chunks) {
        expect(anchors.has(chunk.anchorId ?? "")).toBe(true);
      }
      // Anchors are the deep-link target, so two passages must never share one.
      expect(new Set(chunks.map((chunk) => chunk.anchorId)).size).toBe(
        chunks.length,
      );
    }
  });

  test("no passage is headings only, for any shape", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const blocks = generateBlocks(seed);
      const chunks = chunkDocument({
        ast: astOf(blocks),
        fallbackText: "unused",
      });
      // Generated paragraphs start with their block marker; generated headings
      // do not, so a passage's segments say whether it carries body text.
      const hasBody = (text: string): boolean =>
        text.split(SEPARATOR).some((segment) => /^b\d+ /u.test(segment));

      if (blocks.every((block) => block.type === "heading")) {
        // A document that is nothing but headings has no body to attach them
        // to; indexing them is better than indexing nothing.
        expect(chunks).toHaveLength(1);
        continue;
      }
      for (const chunk of chunks) {
        // A heading-only passage would match a query and then show the reader
        // no content.
        expect(hasBody(chunk.text)).toBe(true);
      }
    }
  });

  test("blank blocks are dropped rather than emitted as empty passages", () => {
    const chunks = chunkDocument({
      ast: astOf([
        paragraph(0, "   "),
        paragraph(1, "real text"),
        paragraph(2, "\n\t"),
      ]),
      fallbackText: "unused",
    });
    expect(chunks).toHaveLength(1);
    expect(chunks.at(0)?.text).toBe("real text");
  });
});

describe("chunkDocument boundaries", () => {
  test("a block larger than the target band becomes its own passage, whole", () => {
    const oversized = `giant ${"word ".repeat(2000).trim()}`;
    const chunks = chunkDocument({
      ast: astOf([
        paragraph(0, "before"),
        paragraph(1, oversized),
        paragraph(2, "after"),
      ]),
      fallbackText: "unused",
    });

    const oversizedChunks = chunks.filter((chunk) =>
      chunk.text.includes("giant"),
    );
    expect(oversizedChunks).toHaveLength(1);
    // Never split mid-block: the passage is the block, not a prefix of it.
    expect(oversizedChunks.at(0)?.text).toBe(oversized);
  });

  test("a heading opens the passage that carries its section and never stands alone", () => {
    const body = "para ".repeat(400).trim();
    const chunks = chunkDocument({
      ast: astOf([
        heading(0, 1, "Rozsudek"),
        heading(1, 2, "Odůvodnění"),
        paragraph(2, body),
        paragraph(3, body),
        paragraph(4, body),
      ]),
      fallbackText: "unused",
    });

    // Two consecutive headings do not produce a heading-only passage.
    const first = chunks.at(0);
    expect(first?.text.startsWith("Rozsudek\n\nOdůvodnění\n\npara")).toBe(true);
    expect(first?.headingPath).toEqual(["Rozsudek", "Odůvodnění"]);

    // Continuation passages keep the section context without repeating it in
    // the body, so those heading terms are not counted N times.
    for (const chunk of chunks.slice(1)) {
      expect(chunk.headingPath).toEqual(["Rozsudek", "Odůvodnění"]);
      expect(chunk.text).not.toContain("Odůvodnění");
    }
  });

  test("headingPath is the ancestry, with siblings popped", () => {
    const chunks = chunkDocument({
      ast: astOf([
        heading(0, 1, "I"),
        heading(1, 2, "I.A"),
        paragraph(2, "a ".repeat(600).trim()),
        heading(3, 2, "I.B"),
        paragraph(4, "b ".repeat(600).trim()),
        heading(5, 1, "II"),
        paragraph(6, "c ".repeat(600).trim()),
      ]),
      fallbackText: "unused",
    });

    expect(chunks.map((chunk) => formatHeadingPath(chunk.headingPath))).toEqual(
      ["I > I.A", "I > I.B", "II"],
    );
  });
});

describe("chunkDocument never emits a body-less passage", () => {
  test("a heading trailing a full passage joins it instead of standing alone", () => {
    const body = "para ".repeat(400).trim();
    const chunks = chunkDocument({
      ast: astOf([
        heading(0, 1, "Odůvodnění"),
        paragraph(1, body),
        paragraph(2, body),
        heading(3, 1, "Poučení"),
      ]),
      fallbackText: "unused",
    });

    // The trailing heading has no section under it, so it cannot open a
    // passage; dropping it would lose text, so it joins the previous one.
    expect(chunks.at(-1)?.text.endsWith("Poučení")).toBe(true);
    expect(chunks.filter((chunk) => chunk.text === "Poučení")).toHaveLength(0);
    // Still lossless.
    expect(chunks.map((chunk) => chunk.text).join(SEPARATOR)).toBe(
      ["Odůvodnění", body, body, "Poučení"].join(SEPARATOR),
    );
  });

  test("a document of nothing but headings is emitted as one passage", () => {
    const chunks = chunkDocument({
      ast: astOf([
        heading(0, 1, "Rozsudek"),
        heading(1, 2, "Odůvodnění"),
        heading(2, 2, "Poučení"),
      ]),
      fallbackText: "",
    });

    // There is no body to attach them to, and the headings are the only text
    // the document has — indexing nothing would drop it from search entirely.
    expect(chunks).toHaveLength(1);
    expect(chunks.at(0)?.text).toBe(
      ["Rozsudek", "Odůvodnění", "Poučení"].join(SEPARATOR),
    );
  });

  // The 2s deadline matters: a regression here hangs instead of failing, and
  // the deadline turns it back into a readable failure.
  test("an invalid heading level is rejected before chunking", () => {
    const ast = parseDocumentAst(
      JSON.stringify({
        version: 1,
        source: { system: "t", documentId: "d", webUrl: "", printUrl: "" },
        metadata: {
          caseNumber: null,
          ecli: null,
          court: null,
          decisionDate: null,
          decisionType: null,
          keywords: [],
          statutes: [],
        },
        blocks: [
          {
            id: "h0",
            anchorId: "h0",
            type: "heading",
            level: 0,
            inlines: [],
            plainText: "Zero",
          },
          {
            id: "h1",
            anchorId: "h1",
            type: "heading",
            level: -3,
            inlines: [],
            plainText: "Negative",
          },
          {
            id: "p0",
            anchorId: "p0",
            type: "paragraph",
            inlines: [],
            plainText: "body",
          },
        ],
      }),
    );

    expect(ast).toBeNull();
    const chunks = chunkDocument({ ast, fallbackText: "unused" });
    expect(chunks.map((chunk) => chunk.text)).toEqual(["unused"]);
  }, 2000);
});

describe("chunkDocument with an image block", () => {
  test("keeps every text block anchored and skips the image's empty text", () => {
    const chunks = chunkDocument({
      ast: astOf([
        heading(0, 1, "Title"),
        {
          id: "img0",
          anchorId: "img0-anchor",
          type: "image",
          src: "https://example.test/seal.png",
          plainText: "",
        },
        paragraph(0, "body"),
      ]),
      fallbackText: "unused",
    });

    expect(chunks.map((chunk) => chunk.anchorId)).toEqual(["h0-anchor"]);
    expect(chunks.map((chunk) => chunk.headingPath)).toEqual([["Title"]]);
    expect(chunks.map((chunk) => chunk.text)).toEqual([
      `Title${SEPARATOR}body`,
    ]);
  });

  test("an image with alt text is a passage of its own words", () => {
    const chunks = chunkDocument({
      ast: astOf([
        {
          id: "img0",
          anchorId: "img0-anchor",
          type: "image",
          src: "https://example.test/map.png",
          alt: "Map of the disputed parcel",
          plainText: "Map of the disputed parcel",
        },
      ]),
      fallbackText: "unused",
    });

    expect(chunks.map((chunk) => chunk.anchorId)).toEqual(["img0-anchor"]);
    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "Map of the disputed parcel",
    ]);
  });
});

describe("chunkDocument fallbacks", () => {
  test("no AST splits the plain text on blank lines, unanchored", () => {
    const first = "alfa ".repeat(400).trim();
    const second = "beta ".repeat(400).trim();
    const chunks = chunkDocument({
      ast: null,
      fallbackText: `${first}\n\n${second}`,
    });

    expect(chunks.map((chunk) => chunk.text).join(SEPARATOR)).toBe(
      `${first}${SEPARATOR}${second}`,
    );
    for (const chunk of chunks) {
      expect(chunk.anchorId).toBeNull();
      expect(chunk.headingPath).toEqual([]);
    }
  });

  test("junk blocks are rejected and degrade to the canonical text", () => {
    const ast = parseDocumentAst(
      JSON.stringify({
        version: 1,
        blocks: [{ junk: true }, 42, null],
      }),
    );
    expect(ast).toBeNull();

    const chunks = chunkDocument({
      ast,
      fallbackText: "the canonical text\n\nsecond paragraph",
    });

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      ["the canonical text", "second paragraph"].join(SEPARATOR),
    ]);
    for (const chunk of chunks) {
      expect(chunk.anchorId).toBeNull();
    }
  });

  test("one malformed block condemns the whole AST, not just itself", () => {
    // Skipping the bad block would silently drop whatever it held; the
    // canonical text is complete, so it is the safer source.
    const ast = parseDocumentAst(
      JSON.stringify({
        version: 1,
        blocks: [
          {
            id: "p0",
            anchorId: "p0",
            type: "paragraph",
            inlines: [],
            plainText: "a good block",
          },
          { id: "p1", anchorId: "p1", type: "paragraph", plainText: 7 },
        ],
      }),
    );

    const chunks = chunkDocument({ ast, fallbackText: "complete text" });

    expect(chunks.map((chunk) => chunk.text)).toEqual(["complete text"]);
  });

  test("a heading missing its level is not chunkable", () => {
    // The ancestry stack reads `level`; without it the heading cannot be
    // placed, so the document takes the text path.
    const ast = parseDocumentAst(
      JSON.stringify({
        version: 1,
        blocks: [
          { id: "h0", anchorId: "h0", type: "heading", plainText: "Nadpis" },
        ],
      }),
    );

    expect(
      chunkDocument({ ast, fallbackText: "text instead" }).map(
        (chunk) => chunk.text,
      ),
    ).toEqual(["text instead"]);
  });

  test("an AST that parsed but has no readable block degrades to the text", () => {
    const chunks = chunkDocument({
      ast: astOf([paragraph(0, "  ")]),
      fallbackText: "the text that survived",
    });
    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "the text that survived",
    ]);
  });

  test("a document with neither AST nor text still yields one passage", () => {
    const chunks = chunkDocument({ ast: null, fallbackText: "   " });
    // Emitting nothing would drop a decision that still has indexable
    // metadata out of every filtered search.
    expect(chunks).toEqual([
      { seq: 0, text: "", anchorId: null, headingPath: [] },
    ]);
  });
});

describe("structural budget", () => {
  test("a block count past the ceiling throws instead of walking", () => {
    const block = paragraph(0, "body text");
    const blocks = Array.from({ length: 400_001 }, () => block);
    expect(() =>
      chunkDocument({ ast: astOf(blocks), fallbackText: "" }),
    ).toThrow(/ceiling/u);
    expect(() => caseLawNoteCallProjectionChanges(astOf(blocks))).toThrow(
      /ceiling/u,
    );
  });

  test("fallback text past the ceiling throws instead of splitting", () => {
    expect(() =>
      chunkDocument({ ast: null, fallbackText: "x".repeat(30_000_001) }),
    ).toThrow(/ceiling/u);
  });

  test("heading levels outside the AST union are rejected", () => {
    const ast = parseDocumentAst(
      JSON.stringify({
        version: 1,
        source: { system: "t", documentId: "d", webUrl: "", printUrl: "" },
        metadata: {
          caseNumber: null,
          ecli: null,
          court: null,
          decisionDate: null,
          decisionType: null,
          keywords: [],
          statutes: [],
        },
        blocks: [
          {
            id: "h0",
            anchorId: "h0-anchor",
            type: "heading",
            level: 7,
            inlines: [],
            plainText: "Invalid heading",
          },
          {
            id: "p100",
            anchorId: "p100-anchor",
            type: "paragraph",
            inlines: [],
            plainText: "body under deep headings",
          },
        ],
      }),
    );
    expect(ast).toBeNull();
    expect(chunkDocument({ ast, fallbackText: "canonical text" })).toEqual([
      { seq: 0, text: "canonical text", anchorId: null, headingPath: [] },
    ]);
  });
});

describe("AST character budget", () => {
  test("one oversized block throws instead of chunking", () => {
    const blocks = [paragraph(0, "x".repeat(30_000_001))];
    expect(() =>
      chunkDocument({ ast: astOf(blocks), fallbackText: "" }),
    ).toThrow(/ceiling/u);
  });
});
