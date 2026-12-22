import { describe, expect, test } from "bun:test";

import { parseEcjDecisionHtml as uncheckedParseEcjDecisionHtml } from "@stll/case-law-parsers/eu-ecj";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { load } from "@stll/html";

import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";

/**
 * The Court's older HTML layout: each numbered paragraph and each sub-heading
 * is a two-cell table (`p.count` beside `p.normal`), and the table of contents
 * follows the signatures in a `div.toc` of `CTOCn` entries. A quoted statute
 * sets its own headings in the same rows, so a marked row is a heading only
 * where that table of contents proves it, whatever its alphabet or wording.
 */
const parseEcjDecisionHtml = guardParser(uncheckedParseEcjDecisionHtml);

const row = (marker: string, text: string) =>
  `<table><tr><td valign="top"><p class="count">${marker}</p></td><td valign="top"><p class="normal">${text}</p></td></tr></table>`;

const entry = (depth: number, title: string, page = " 2") =>
  `<p class="CTOC${depth}"><span>${title}</span><span>${page}</span></p>`;

type CourtPage = {
  body: readonly string[];
  contents?: readonly string[];
  container?: "div.toc" | "none";
};

const courtPage = ({
  body,
  contents,
  container = "div.toc",
}: CourtPage): string =>
  [
    "<html><body>",
    '<p class="C19Centre">JUDGMENT OF THE GENERAL COURT</p>',
    '<p class="C19Centre">1 January 2018</p>',
    '<p class="C71Indicateur">Competition – Agreements</p>',
    '<p class="C02AlineaAltA">In Case T-1/14,</p>',
    '<p class="C75Debutdesmotifs">Judgment</p>',
    row("1", "The applicants make medicines."),
    ...body,
    '<p class="C41DispositifIntroduction">On those grounds,</p>',
    '<p class="C08Dispositif">1. Dismisses the action;</p>',
    '<div class="signatures"><p class="C77SignaturesComposition"><span class="signatory">Judge A</span></p></div>',
    ...(contents === undefined
      ? []
      : [
          ...(container === "none" ? [] : ['<div class="toc">']),
          '<p class="C19Centre"><span>Table of contents</span></p>',
          ...contents,
          ...(container === "none" ? [] : ["</div>"]),
        ]),
    "</body></html>",
  ].join("");

const blocksOf = (html: string, language = "en") =>
  parseEcjDecisionHtml({
    caseNumber: "T-1/14",
    ecli: undefined,
    court: "General Court",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: undefined,
    language,
    celex: "62014TJ0001",
    html,
  }).documentAst.blocks;

type Blocks = ReturnType<typeof blocksOf>;

/** Every section heading between the judgment's own line and its ruling. */
const subHeadingsOf = (blocks: Blocks) =>
  blocks.flatMap((block) =>
    block.type === "heading" &&
    block.role === "section-heading" &&
    !/^(?:Judgment|On those grounds)/u.test(block.plainText)
      ? [{ level: block.level, text: block.plainText }]
      : [],
  );

const textsWithRole = (blocks: Blocks, role: string): string[] =>
  blocks.flatMap((block) =>
    block.type === "paragraph" && block.role === role ? [block.plainText] : [],
  );

describe("a marked row the document's contents list", () => {
  test.each([
    ["Latin", ["I.", "A.", "(a)", "1)", "(1)", "ii)", "AA.", "–"]],
    ["Greek", ["I.", "Α.", "α)", "1)", "β)", "ΑΑ.", "αα)"]],
    ["Bulgarian", ["I.", "А.", "а)", "1)", "б)", "Б.", "бб)"]],
  ])("is a heading with any %s marker", (_, markers) => {
    const title = (index: number) => `Title number ${index} of the judgment`;
    const blocks = blocksOf(
      courtPage({
        body: markers.map((marker, index) => row(marker, title(index))),
        contents: markers.map((marker, index) =>
          entry(1, `${marker} ${title(index)}`),
        ),
      }),
    );
    expect(subHeadingsOf(blocks).map(({ text }) => text)).toEqual(
      markers.map((marker, index) => `${marker} ${title(index)}`),
    );
  });

  test("is a heading where the contents stand in no container", () => {
    const page = {
      body: [
        row("I.", "Background"),
        row("A.", "The applicants"),
        row("II.", "A heading the contents do not list"),
      ],
      contents: [entry(1, "I. Background"), entry(2, "A. The applicants")],
    };
    const contained = blocksOf(courtPage(page));
    const bare = blocksOf(courtPage({ ...page, container: "none" }));
    expect(subHeadingsOf(bare)).toEqual([
      { level: 1, text: "I. Background" },
      { level: 2, text: "A. The applicants" },
    ]);
    // What lists the headings is what is read as the contents, either way.
    expect(textsWithRole(bare, "publisher-note")).toEqual([
      "Table of contents",
      "I. Background 2",
      "A. The applicants 2",
    ]);
    expect(bare.map(({ type, plainText }) => ({ type, plainText }))).toEqual(
      contained.map(({ type, plainText }) => ({ type, plainText })),
    );
  });

  test("is a heading whatever it opens on or closes with", () => {
    const titles = [
      "The scope of the directive (Directive 2001/83)",
      "“Potential competition” and its meaning",
      "The concept of “restriction by object”",
      "2004 and 2014 Guidelines",
      "Was there an infringement?",
      "The judgment of 12 December 2018",
      "Costs.",
      "The second limb of the first complaint, alleging that excessive weight was given to the price criterion in the market analysis, and the third complaint, raised in the alternative, alleging that the econometric analysis is flawed",
    ];
    const printed = titles.map((title, index) => `${index + 1}. ${title}`);
    const body = titles.map((title, index) => row(`${index + 1}.`, title));
    for (const page of [" 12", ""]) {
      const blocks = blocksOf(
        courtPage({
          body,
          contents: printed.map((title) => entry(3, title, page)),
        }),
      );
      expect(subHeadingsOf(blocks).map(({ text }) => text)).toEqual(printed);
    }
  });

  test("takes its level from the contents, as the Court's classed headings do", () => {
    const blocks = blocksOf(
      courtPage({
        body: [
          row("I.", "Background"),
          row("A.", "The applicants"),
          row("1.", "Their business"),
          row("(a)", "Their medicines"),
        ],
        contents: [
          entry(1, "I. Background"),
          entry(2, "A. The applicants"),
          entry(3, "1. Their business"),
          entry(4, "(a) Their medicines"),
        ],
      }),
    );
    expect(subHeadingsOf(blocks).map(({ level }) => level)).toEqual([
      1, 2, 3, 3,
    ]);
  });

  test("is matched past a footnote call the contents leave out", () => {
    const blocks = blocksOf(
      courtPage({
        body: [
          row("I.", 'Background<a id="c-2" href="#t-2">(2)</a>'),
          row("II.", "Law"),
        ],
        contents: [entry(1, "I. Background"), entry(1, "II. Law")],
      }),
    );
    expect(subHeadingsOf(blocks)).toHaveLength(2);
  });
});

describe("the contents are matched in order, each entry once", () => {
  test("a title the judgment repeats is a heading at each of its places", () => {
    const parts = [
      { depth: 1, marker: "I.", text: "First plea" },
      { depth: 2, marker: "(a)", text: "Arguments of the parties" },
      { depth: 2, marker: "(b)", text: "Findings of the Court" },
      { depth: 1, marker: "II.", text: "Second plea" },
      { depth: 2, marker: "(a)", text: "Arguments of the parties" },
      { depth: 2, marker: "(b)", text: "Findings of the Court" },
    ];
    const blocks = blocksOf(
      courtPage({
        body: parts.map(({ marker, text }) => row(marker, text)),
        contents: parts.map(({ depth, marker, text }) =>
          entry(depth, `${marker} ${text}`),
        ),
      }),
    );
    expect(subHeadingsOf(blocks)).toEqual(
      parts.map(({ depth, marker, text }) => ({
        level: depth === 1 ? 1 : 2,
        text: `${marker} ${text}`,
      })),
    );
  });

  test("a quoted statute's heading that repeats a listed title takes no entry", () => {
    const blocks = blocksOf(
      courtPage({
        body: [
          row("I.", "General provisions"),
          row("II.", "The national law"),
          '<p class="normal">„The statute reads:</p>',
          row("I.", "General provisions"),
          '<p class="normal">§ 1. This statute applies to all.”</p>',
          row("III.", "Assessment"),
        ],
        contents: [
          entry(1, "I. General provisions"),
          entry(1, "II. The national law"),
          entry(1, "III. Assessment"),
        ],
      }),
    );
    expect(subHeadingsOf(blocks).map(({ text }) => text)).toEqual([
      "I. General provisions",
      "II. The national law",
      "III. Assessment",
    ]);
    const repeated = blocks.filter(
      ({ plainText }) => plainText === "I. General provisions",
    );
    expect(repeated.map(({ type }) => type)).toEqual(["heading", "paragraph"]);
  });

  test("two rows that fit one place are told apart by nothing, so neither is a heading", () => {
    const blocks = blocksOf(
      courtPage({
        body: [
          row("I.", "Background"),
          row("II.", "General provisions"),
          row("II.", "General provisions"),
          row("III.", "Assessment"),
        ],
        contents: [
          entry(1, "I. Background"),
          entry(1, "II. General provisions"),
          entry(1, "III. Assessment"),
        ],
      }),
    );
    expect(subHeadingsOf(blocks).map(({ text }) => text)).toEqual([
      "I. Background",
      "III. Assessment",
    ]);
  });

  test("an entry the body prints differently does not hold up the ones after it", () => {
    const blocks = blocksOf(
      courtPage({
        body: [
          row("I.", "Background"),
          row("II.", "The plea alleging an error of law"),
          row("III.", "Assessment"),
        ],
        contents: [
          entry(1, "I. Background"),
          entry(1, "II. The plea"),
          entry(1, "III. Assessment"),
        ],
      }),
    );
    expect(subHeadingsOf(blocks).map(({ text }) => text)).toEqual([
      "I. Background",
      "III. Assessment",
    ]);
  });
});

describe("a row the contents do not prove stays a paragraph", () => {
  const rows = [
    row("I.", "Indecent acts with a young person of the same sex"),
    row("–", "the patents were weak and the applicants knew it"),
    row("ii)", "the law of one or more Member States"),
  ];

  test("where the contents list other headings", () => {
    const blocks = blocksOf(
      courtPage({
        body: [row("I.", "Background"), ...rows],
        contents: [entry(1, "I. Background")],
      }),
    );
    expect(subHeadingsOf(blocks).map(({ text }) => text)).toEqual([
      "I. Background",
    ]);
  });

  test("known limit: where the document prints no contents, its own headings included", () => {
    // Nothing in the markup tells a heading from a quoted statute's or a
    // list item there, so no row is taken.
    const blocks = blocksOf(
      courtPage({ body: [row("I.", "Background to the dispute"), ...rows] }),
    );
    expect(subHeadingsOf(blocks)).toEqual([]);
  });

  test("where it is a numbered paragraph or a plain line of a sentence", () => {
    const lines = [
      "must be interpreted as meaning that",
      "„A quoted passage that ends as a sentence does.”",
    ];
    const blocks = blocksOf(
      courtPage({
        body: [
          row("I.", "Background"),
          ...lines.map((line) => `<p class="C02AlineaAltA">${line}</p>`),
        ],
        contents: [entry(1, "I. Background")],
      }),
    );
    for (const line of [...lines, "1 The applicants make medicines."]) {
      expect(
        blocks.find(({ plainText }) => plainText === line)?.type,
        line,
      ).toBe("paragraph");
    }
  });

  test("where the row is the converter's own", () => {
    // The converter numbers the questions referred and quoted provisions in
    // the same two-cell rows, under its own class prefix.
    const blocks = blocksOf(
      [
        "<html><body>",
        "<p class='coj-sum-title-1'>JUDGMENT OF THE COURT</p>",
        "<table><tr><td><p class='coj-count' id='point1'>1</p></td><td><p class='coj-normal'>The questions referred are:</p></td></tr></table>",
        "<table><tr><td><p class='coj-count'>i)</p></td><td><p class='coj-normal'>the safeguards applied in the third country, or</p></td></tr></table>",
        "<table><tr><td><p class='coj-count'>ii)</p></td><td><p class='coj-normal'>the law of one or more Member States and the rules of the third country</p></td></tr></table>",
        "</body></html>",
      ].join(""),
    );
    expect(
      blocks.find((block) =>
        block.plainText.endsWith("the rules of the third country"),
      )?.type,
    ).toBe("paragraph");
  });
});

test("the contents after the signatures are publisher notes, not the ruling", () => {
  const blocks = blocksOf(
    courtPage({
      body: [row("I.", "Background")],
      contents: [entry(1, "I. Background")],
    }),
  );
  expect(textsWithRole(blocks, "holding")).toEqual([
    "1. Dismisses the action;",
  ]);
  expect(textsWithRole(blocks, "publisher-note")).toEqual([
    "Table of contents",
    "I. Background 2",
  ]);
});

test("duplicate contents entries at different depths leave the single matching row a paragraph", () => {
  const blocks = blocksOf(
    courtPage({
      body: [row("II.", "General provisions")],
      contents: [
        entry(1, "II. General provisions"),
        entry(2, "II. General provisions"),
      ],
    }),
  );
  expect(
    blocks.find((block) => block.plainText === "II. General provisions")?.type,
  ).toBe("paragraph");
});

const realPage = async (file: string): Promise<string> =>
  new TextDecoder().decode(
    Bun.gunzipSync(await Bun.file(new URL(file, PARSER_FIXTURES_DIR)).bytes()),
  );

const unspaced = (text: string): string => text.replaceAll(/\s+/gu, "");

describe("the Court's recorded pages", () => {
  test.each(["en", "ro"])(
    "62014TJ0691 (%s): the headings are the contents, entry for entry",
    async (language) => {
      const source = await realPage(`eu-ecj/62014TJ0691.${language}.html.gz`);
      const $ = load(source);
      const entries = $("div.toc p[class^='CTOC']").toArray();
      expect(entries).toHaveLength(191);
      const blocks = blocksOf(source, language);

      // Beside the listed headings the page has the judgment's own line and
      // the sentence introducing the ruling.
      const headings = blocks.filter(
        (block) => block.type === "heading" && block.role === "section-heading",
      );
      expect(
        headings.slice(1, -1).map(({ plainText }) => unspaced(plainText)),
      ).toEqual(
        entries.map((node) => unspaced($(node).find("span").first().text())),
      );

      // The contents' title and its entries are the publisher's.
      expect(textsWithRole(blocks, "publisher-note")).toHaveLength(192);
      expect(textsWithRole(blocks, "holding")).toHaveLength(7);
    },
  );

  test("62014TJ0684 (fr): contents printed with no container are not the ruling", async () => {
    const source = await realPage("eu-ecj-court-html/62014TJ0684.fr.html.gz");
    const $ = load(source);
    const entries = $("p[class^='CTOC']").toArray();
    expect(entries).toHaveLength(46);
    const blocks = blocksOf(source, "fr");
    expect(textsWithRole(blocks, "publisher-note").map(unspaced)).toEqual(
      ["Table des matières", ...entries.map((node) => $(node).text())].map(
        unspaced,
      ),
    );
    expect(textsWithRole(blocks, "holding").map(unspaced)).toEqual(
      $("p.C08Dispositif")
        .toArray()
        .map((node) => unspaced($(node).text())),
    );
    expect(textsWithRole(blocks, "signature")).toEqual([
      "Gervasoni Madise",
      "da Silva Passos",
      "Ainsi prononcé en audience publique à Luxembourg, le 12 décembre 2018.",
      "Signatures",
    ]);
  });
});
