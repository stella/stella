import { describe, expect, test } from "bun:test";

import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { parseSkUsDocumentXhtml as uncheckedParseSkUsDocumentXhtml } from "@stll/case-law-parsers/sk-us";
import {
  type Block,
  type HeadingBlock,
  type ParagraphBlock,
  projectPlainText,
} from "@stll/legal-ast/document-ast";

import { chunkDocument } from "@/api/lib/corpus-index/chunking";
import { readGzipJson } from "@/api/lib/gzip-json";
import { toPlainCorpusText } from "@/api/mcp/tool-utils";

const parseSkUsDocumentXhtml = guardParser(uncheckedParseSkUsDocumentXhtml);

const FIXTURES = new URL("__fixtures__/", import.meta.url);

/** A recorded `dms/content` response: the decision as base64 XHTML. */
const parsedFixtureResult = async (name: string, caseNumber: string) => {
  const payload = await readGzipJson(
    new URL(`${name}.content.json.gz`, FIXTURES),
  );
  const content =
    typeof payload === "object" &&
    payload !== null &&
    "content" in payload &&
    typeof payload.content === "string"
      ? payload.content
      : "";
  expect(content).not.toBe("");
  return parseSkUsDocumentXhtml({
    xhtml: Buffer.from(content, "base64").toString("utf-8"),
    caseNumber,
    ecli: undefined,
    court: "Ústavný súd SR",
    decisionDate: undefined,
    decisionType: undefined,
    documentUrl: "https://www.ustavnysud.sk/docDownload/fixture",
  });
};

const parsedFixture = async (name: string, caseNumber: string) =>
  (await parsedFixtureResult(name, caseNumber)).documentAst.blocks;

/** What search and the reader see: the text the stored inlines project to. */
const textOf = (block: HeadingBlock | ParagraphBlock): string =>
  projectPlainText(block.inlines);

const paragraphs = (blocks: readonly Block[]): ParagraphBlock[] =>
  blocks.filter((block): block is ParagraphBlock => block.type === "paragraph");

const headings = (blocks: readonly Block[], level?: number): string[] =>
  blocks.flatMap((block) =>
    block.type === "heading" && (level === undefined || block.level === level)
      ? [textOf(block)]
      : [],
  );

test("uneven spaced chunks retain the words and numbered paragraphs of I. ÚS 618/2026", async () => {
  const blocks = await parsedFixture("sk-us-i-us-618-2026", "I. ÚS 618/2026");
  expect(headings(blocks, 2)).toEqual(["rozhodol:", "Odôvodnenie:"]);
  const texts = paragraphs(blocks).map(textOf);
  expect(texts.some((text) => text.includes("je vylúčený z konania"))).toBe(
    true,
  );
  expect(
    texts.some((text) => text.startsWith("Poučenie: Proti tomuto rozhodnutiu")),
  ).toBe(true);
  expect(texts.some((text) => text.includes("a o zmene a doplnení"))).toBe(
    true,
  );
  expect(
    paragraphs(blocks)
      .filter((block) => block.role !== "holding" && block.number !== undefined)
      .map((block) => block.number),
  ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
});

test.each([
  ["sk-us-pl-us-1-2021", "PL. ÚS 1/2021", "a v súlade"],
  ["sk-us-pl-us-10-2014", "PL. ÚS 10/2014", "i z hľadiska"],
  ["sk-us-pl-us-10-2014", "PL. ÚS 10/2014", "a k predmetnej veci"],
])(
  "ordinary short words remain separate in %s: %s, %s",
  async (name, caseNumber, phrase) => {
    const blocks = await parsedFixture(name, caseNumber);
    expect(
      paragraphs(blocks)
        .map(textOf)
        .some((text) => text.includes(phrase)),
    ).toBe(true);
  },
);

describe("letter-spaced emphasis (PL. ÚS 15/98)", () => {
  test("short spaced words keep the gaps between them", async () => {
    const blocks = await parsedFixture("sk-us-pl-us-15-98", "PL. ÚS 15/98");
    const holding = paragraphs(blocks).filter(
      (block) => block.role === "holding",
    );
    // The court prints `zákonov   n i e   j e   v súlade`: one space between
    // letters, three between words. Read letter by letter, the gaps welded
    // the words into `niejev`.
    expect(
      holding.map(textOf).filter((text) => text.includes("nie je v súlade")),
    ).toHaveLength(5);
    expect(
      blocks
        .map((block) => ("inlines" in block ? textOf(block) : ""))
        .join("\n"),
    ).not.toContain("niejev");
    expect(holding.map(textOf).at(-1)).toBe(
      "6. Vo zvyšnej časti návrhu nevyhovuje.",
    );
  });

  test("the holding marker sharing a line with the first point is a heading of its own", async () => {
    const blocks = await parsedFixture("sk-us-pl-us-15-98", "PL. ÚS 15/98");
    expect(headings(blocks, 2)).toEqual(["rozhodol:", "Odôvodnenie:"]);
    const firstPoint = paragraphs(blocks).find(
      (block) => block.role === "holding",
    );
    expect(firstPoint === undefined ? "" : textOf(firstPoint)).toStartWith(
      "1. Ustanovenie čl. I § 23 ods. 1",
    );
    // The reasoning's first paragraph is a paragraph, not glued to its marker.
    const reasoning = blocks.findIndex(
      (block) => block.type === "heading" && block.anchorId === "h-reasoning",
    );
    const next = blocks[reasoning + 1];
    expect(next?.type).toBe("paragraph");
    expect(next?.type === "paragraph" ? textOf(next) : "").toStartWith(
      "Ústavnému súdu Slovenskej republiky bol 30. júna 1998",
    );
  });
});

describe("the page numbers the markup keeps from the file", () => {
  test("a page number opening a page's first line leaves the text, and the page break leaves the sentence", async () => {
    const blocks = await parsedFixture("sk-us-pl-us-15-98", "PL. ÚS 15/98");
    const texts = paragraphs(blocks).map(textOf);
    // `… do Slovenskej` / `3 národnej rady v znení …`: one sentence, one page
    // number between its halves.
    expect(
      texts.some((text) =>
        text.includes(
          "č. 80/1990 Zb. o voľbách do Slovenskej národnej rady v znení neskorších predpisov a o zmene a doplnení ďalších zákonov nie je v súlade s čl. 30 ods. 4 a čl. 31",
        ),
      ),
    ).toBe(true);
    expect(texts.some((text) => text.startsWith("3 národnej rady"))).toBe(
      false,
    );
  });

  test("a numbered point that opens a page keeps its number (PL. ÚS 24/2014)", async () => {
    const blocks = await parsedFixture("sk-us-pl-us-24-2014", "PL. ÚS 24/2014");
    const numbered = paragraphs(blocks).filter(
      (block) => block.number !== undefined,
    );
    expect(numbered.map((block) => block.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    const point = numbered.find((block) => block.number === 4);
    expect(point === undefined ? "" : textOf(point)).toStartWith(
      "Obsah referendových otázok by sa ďalej podľa navrhovateľa „mohol týkať:",
    );
  });

  test("a separate opinion opening a fresh page leaves the page before it short (III. ÚS 86/05)", async () => {
    const blocks = await parsedFixture("sk-us-iii-us-86-05", "III. ÚS 86/05");
    const texts = paragraphs(blocks).map(textOf);
    // Page 21 holds only the decision's closing lines; page 22 opens the
    // separate opinion with the docket. Every page number still leaves.
    expect(texts.filter((text) => /^\d{1,2} \p{Ll}/u.test(text))).toEqual([]);
    expect(
      texts.some((text) =>
        text.includes(
          "Podľa jej vyjadrenia sa o tejto skutočnosti dozvedela až s veľkým časovým odstupom",
        ),
      ),
    ).toBe(true);
  });

  test("a page number closing a page's last line leaves the text (PL. ÚS 1/2021)", async () => {
    const blocks = await parsedFixture("sk-us-pl-us-1-2021", "PL. ÚS 1/2021");
    const first = paragraphs(blocks).find((block) => block.number === 1);
    expect(first === undefined ? "" : textOf(first)).toMatch(
      /\(ďalej len „dodatkový protokol“\) a čl\. 17 Charty/u,
    );
  });
});

describe("the parts of a part (PL. ÚS 1/2021)", () => {
  test("every outline title is a heading, not the head of the paragraph after it", async () => {
    const blocks = await parsedFixture("sk-us-pl-us-1-2021", "PL. ÚS 1/2021");
    const outline = headings(blocks, 4);
    expect(outline).toHaveLength(27);
    expect(outline).toContain("II.1. Stanovisko národnej rady:");
    expect(outline).toContain("III.2.1. Rekodifikácia:");
    // A title the court wrapped onto a second line is one heading.
    expect(outline).toContain(
      "IV.3. Súlad s princípmi právneho štátu vrátane princípu primeranosti (čl. 1 ods. 1 ústavy, čl. 13 ods. 4 ústavy, čl. 16 ods. 2 ústavy):",
    );
    expect(
      paragraphs(blocks).filter((block) => /^[IVX]+\.\d/u.test(textOf(block))),
    ).toEqual([]);
    const council = paragraphs(blocks).find((block) => block.number === 13);
    expect(council === undefined ? "" : textOf(council)).toStartWith(
      "Národná rada vo vyjadrení č. PREDS-138-1/2021",
    );
  });

  test("a part's title printed under its numeral belongs to its heading", async () => {
    const blocks = await parsedFixture("sk-us-pl-us-1-2021", "PL. ÚS 1/2021");
    expect(headings(blocks, 3)).toEqual([
      "I. Návrh na začatie konania",
      "II. Stanoviská účastníkov konania a vedľajšieho účastníka konania a ďalší priebeh konania",
      "III. Východiská na posúdenie dôvodnosti návrhu",
      "IV. Posúdenie dôvodnosti návrhu",
    ]);
  });
});

describe("the state and the formula above a ruling", () => {
  /** The head of the decision, up to its first part marker. */
  const head = (blocks: readonly Block[]) =>
    blocks
      .slice(0, 4)
      .map((block) =>
        block.type === "heading" || block.type === "paragraph"
          ? { type: block.type, role: block.role, text: textOf(block) }
          : { type: block.type },
      );

  test.each([
    // The title, the formula and the docket are set in one type.
    ["sk-us-pl-us-10-2014", "PL. ÚS 10/2014", "PL. ÚS 10/2014-78"],
    // The state is set in the title's type.
    ["sk-us-iii-us-86-05", "III. ÚS 86/05", "III. ÚS 86/05-45"],
  ])(
    "%s: the state and the formula are the opening formula, the title stands alone",
    async (name, caseNumber, docket) => {
      const blocks = await parsedFixture(name, caseNumber);
      expect(head(blocks)).toEqual([
        {
          type: "paragraph",
          role: "opening-formula",
          text: "SLOVENSKÁ REPUBLIKA",
        },
        {
          type: "heading",
          role: "decision-title",
          text: "NÁLEZ Ústavného súdu Slovenskej republiky",
        },
        {
          type: "paragraph",
          role: "opening-formula",
          text: "V mene Slovenskej republiky",
        },
        { type: "paragraph", role: undefined, text: docket },
      ]);
    },
  );
});

describe("PL. ÚS 10/2014", () => {
  test("the hyphen the court's file prints as U+00AD reads as a hyphen", async () => {
    const blocks = await parsedFixture("sk-us-pl-us-10-2014", "PL. ÚS 10/2014");
    const text = blocks
      .map((block) => ("inlines" in block ? textOf(block) : ""))
      .join("\n");
    expect(text).not.toContain(String.fromCodePoint(0xad));
    // The docket under the formula is a line of its own, not the title's.
    expect(paragraphs(blocks).map(textOf)).toContain("PL. ÚS 10/2014-78");
    expect(
      headings(blocks, 1).some((heading) => heading.includes("PL. ÚS")),
    ).toBe(false);
    expect(text).toContain("peer-to-peer (P2P)");
    expect(text).toContain("C-293/12 a C-594/12");
    // Hyphens at a line's end are the court's too: a compound and a docket.
    expect(text).toContain("obrazovo-zvukových");
    expect(text).toContain("Landesregierung a iní, C-293/12 a C-594/12");
  });

  // The file sets its word gaps as no-break spaces; its one plain gap
  // between letters is the seam in the instruction's heading.
  test("the instruction's heading the text layer splits reads whole", async () => {
    const blocks = await parsedFixture("sk-us-pl-us-10-2014", "PL. ÚS 10/2014");
    const text = blocks
      .map((block) => ("inlines" in block ? textOf(block) : ""))
      .join("\n");
    expect(text).toContain("Poučenie");
    expect(text).not.toContain("Pou čenie");
  });

  test("a quoted `takto rozhodol:` inside the reasoning does not turn the reasoning into the holding", async () => {
    const blocks = await parsedFixture("sk-us-pl-us-10-2014", "PL. ÚS 10/2014");
    expect(headings(blocks, 2)).toEqual(["rozhodol:", "Odôvodnenie:"]);
    expect(headings(blocks, 3)).toEqual([
      "I.",
      "II. Ďalší priebeh konania",
      "III. Základné východiská pre rozhodovanie o návrhu skupiny poslancov",
      "IV. Analýza napadnutej právnej úpravy a závery",
      "V.",
    ]);
    const reasoning = blocks.findIndex(
      (block) => block.type === "heading" && block.anchorId === "h-reasoning",
    );
    expect(
      paragraphs(blocks.slice(reasoning)).filter(
        (block) => block.role === "holding",
      ),
    ).toEqual([]);
  });
});

describe("a file that sets its words apart with no-break spaces (II. ÚS 111/2015)", () => {
  const holdingOf = async () => {
    const blocks = await parsedFixture(
      "sk-us-ii-us-111-2015",
      "II. ÚS 111/2015",
    );
    return paragraphs(blocks)
      .filter((block) => block.role === "holding")
      .map(textOf);
  };

  test("each point of the holding is its own paragraph, the one the file runs on after a finished sentence too", async () => {
    const holding = await holdingOf();
    expect(holding.map((text) => /^\d+\./u.exec(text)?.[0])).toEqual([
      "1.",
      "2.",
      "3.",
      "4.",
      "5.",
    ]);
    expect(holding[0]).toEndWith("porušené boli.");
    expect(holding[1]).toStartWith(
      "2. Uznesenie Krajského súdu v Trnave sp. zn. 3 Tos 89/2014",
    );
  });

  test("a word the file splits with a plain space reads whole", async () => {
    const holding = (await holdingOf()).join("\n");
    for (const word of [
      "porušené",
      "zrušuje",
      "priznáva",
      "povinná",
      "uhradiť",
    ]) {
      expect(holding).toContain(word);
    }
    expect(holding).not.toMatch(
      /zru šuje|prizn áva|povinn á|uhradi ť|poru šen/u,
    );
  });

  test("the instruction keeps its heading", async () => {
    const blocks = await parsedFixture(
      "sk-us-ii-us-111-2015",
      "II. ÚS 111/2015",
    );
    const text = blocks
      .map((block) => ("inlines" in block ? textOf(block) : ""))
      .join("\n");
    expect(text).toContain("Poučenie:");
    expect(text).not.toContain("Pou čenie");
  });
});

describe("a file that runs a new block onto a finished sentence with plain spaces", () => {
  test("the next point of the holding opens its own paragraph (III. ÚS 86/05)", async () => {
    const blocks = await parsedFixture("sk-us-iii-us-86-05", "III. ÚS 86/05");
    const holding = paragraphs(blocks)
      .filter((block) => block.role === "holding")
      .map(textOf);
    expect(holding.map((text) => /^\d+\./u.exec(text)?.[0])).toEqual([
      "1.",
      "2.",
      "3.",
      "4.",
    ]);
    expect(holding[0]).toEndWith("porušené boli.");
    expect(holding[1]).toStartWith("2. Zrušuje uznesenie Krajskej prokuratúry");
  });

  test("a part marker ending the holding's line opens the reasoning (III. ÚS 5/2019)", async () => {
    const blocks = await parsedFixture("sk-us-iii-us-5-2019", "III. ÚS 5/2019");
    expect(headings(blocks, 2)).toEqual(["rozhodol:", "Odôvodnenie:"]);
    const holding = paragraphs(blocks)
      .filter((block) => block.role === "holding")
      .map(textOf);
    expect(holding).toHaveLength(1);
    expect(holding[0]).toEndWith(
      "odmieta ako podanú zjavne neoprávnenou osobou.",
    );
  });

  test("a citation's number after an abbreviation stays in its sentence", async () => {
    const blocks = await parsedFixture("sk-us-iii-us-86-05", "III. ÚS 86/05");
    const opened = paragraphs(blocks)
      .map(textOf)
      .filter((text) => /^\d+\. (?:Ústavy|Dohovoru|Trestného)/u.test(text));
    expect(opened).toEqual([]);
  });
});

test("IV. ÚS 344/2012: a parenthesis left open at a page break goes on onto the next page", async () => {
  const blocks = await parsedFixture("sk-us-iv-us-344-2012", "IV. ÚS 344/2012");
  const texts = paragraphs(blocks).map(textOf);
  expect(texts.filter((text) => text.startsWith("C-472/11"))).toEqual([]);
  expect(
    texts.some((text) =>
      text.includes("proti Csaba Csipai a spol. C-472/11 z 21. 2. 2013)"),
    ),
  ).toBe(true);
});

test("reader prose has single word gaps after the layout has been read", async () => {
  const { documentAst, fulltext } = await parsedFixtureResult(
    "sk-us-iv-us-344-2012",
    "fixture",
  );
  const excerpt = /S\s+prihliadnutím\s+na\s+uvedené\s+ústavný\s+súd/u;
  const paragraph = paragraphs(documentAst.blocks).find((block) =>
    excerpt.test(textOf(block)),
  );
  const mcpText = toPlainCorpusText({
    blocks: documentAst.blocks,
    fulltext: null,
  });
  const indexed = chunkDocument({ ast: documentAst, fallbackText: "" })
    .map((chunk) => chunk.text)
    .join("\n\n");
  for (const text of [
    paragraph?.plainText,
    paragraph && textOf(paragraph),
    fulltext,
    mcpText,
    indexed,
  ]) {
    expect(text?.match(excerpt)?.[0]).toBe(
      "S prihliadnutím na uvedené ústavný súd",
    );
  }
});

test("III. ÚS 298/2018: the unlabelled paragraph that opens the reasoning is paragraph 1 of the printed run", async () => {
  const blocks = await parsedFixture(
    "sk-us-iii-us-298-2018",
    "III. ÚS 298/2018",
  );
  const numbered = paragraphs(blocks).filter(
    (block) => block.number !== undefined,
  );
  expect(numbered.map((block) => block.number)).toEqual(
    Array.from({ length: 36 }, (_, index) => index + 1),
  );
  const texts = numbered.map(textOf);
  // The court printed no "1.": that paragraph keeps its text whole.
  expect(texts[0]).toStartWith("Ústavný súd Slovenskej republiky");
  expect(texts[1]).toStartWith("Zo sťažnosti");
  expect(texts[3]).toStartWith("So");
  // No printed label is left at the start of a reasoning paragraph.
  expect(
    paragraphs(blocks)
      .filter((block) => block.role !== "holding")
      .map(textOf)
      .filter((text) => /^\d+\.\s/u.test(text)),
  ).toEqual([]);
});
