import { describe, expect, test } from "bun:test";

import { parseRisDecisionXml as uncheckedParseRisDecisionXml } from "@stll/case-law-parsers/at-ris";
import {
  blocksTextFidelity,
  isRisElement,
  readRisContent,
  risTextFidelity,
} from "@stll/case-law-parsers/at-ris-markup";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { load } from "@stll/html";
import {
  type Block,
  type Inline,
  projectPlainText,
} from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER } from "@stll/legal-ast/inline";

import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";

const parseRisDecisionXml = guardParser(uncheckedParseRisDecisionXml);

const FIXTURES = [
  "at-ris-bks-gesperrt",
  "at-ris-bvwg-beschluss",
  "at-ris-lvwg-kaernten",
  "at-ris-lvwg-noe",
  "at-ris-ogh-sachwalter",
  "at-ris-ogh-strafsache",
  "at-ris-umse-abstand",
  "at-ris-verg-bva",
  "at-ris-verg-liste",
  "at-ris-vwgh-randnummern",
] as const;

const fixtureXml = async (name: string): Promise<string> =>
  await Bun.file(new URL(`${name}.xml`, PARSER_FIXTURES_DIR)).text();

const parseXml = (xml: string) =>
  parseRisDecisionXml({
    sourceDocumentId: "doc",
    caseNumber: "1",
    ecli: undefined,
    court: "court",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: undefined,
    xml,
  });

const parseFixture = async (name: string) =>
  parseXml(await fixtureXml(name)).unwrap();

const textOf = (blocks: readonly Block[]): string =>
  blocks.map((block) => block.plainText).join("\n");

const inlineTypes = (inlines: readonly Inline[]): string[] =>
  inlines.flatMap((inline) => [
    inline.type,
    ...("children" in inline ? inlineTypes(inline.children) : []),
  ]);

const wrapped = (body: string): string =>
  `<risdok><nutzdaten><abschnitt>${body}</abschnitt></nutzdaten></risdok>`;

describe("RIS element vocabulary", () => {
  test.each(FIXTURES)(
    "%s: every element it prints is in the table",
    async (name) => {
      const $ = load(await fixtureXml(name), { xml: true });
      const names = new Set(
        $("nutzdaten *")
          .toArray()
          .flatMap((element) => ("name" in element ? [element.name] : [])),
      );
      expect([...names].filter((element) => !isRisElement(element))).toEqual(
        [],
      );
      expect(parseXml(await fixtureXml(name)).unwrap().unknownElements).toEqual(
        [],
      );
    },
  );

  test("an element outside the table still contributes its text and is reported", () => {
    const parsed = parseXml(
      wrapped('<absatz ct="text">vor <neu>mitten</neu> nach</absatz>'),
    ).unwrap();
    expect(parsed.documentAst.blocks.map(({ plainText }) => plainText)).toEqual(
      ["vor mitten nach"],
    );
    expect(parsed.unknownElements).toEqual(["neu"]);
  });
});

describe("RIS embedded files", () => {
  const picture = (name: string) =>
    `<absatz typ="erltext" ct="text"><binary nr="1" shapetype="is" datatype="png"><src>/Dokumente/Bvwg/X/${name}</src></binary></absatz>`;

  test("a picture leaves a marker where it stands, never its address", () => {
    const before =
      "Die Karte zeigt die Aufteilung des Landes unter den Gruppierungen";
    const parsed = parseXml(
      wrapped(
        `<absatz typ="erltext" ct="text">${before}</absatz>${picture("a.png")}<absatz typ="erltext" ct="text">und den Stand danach.</absatz>`,
      ),
    ).unwrap();
    expect(parsed.documentAst.blocks.map(({ plainText }) => plainText)).toEqual(
      [before, IMAGE_PLACEHOLDER.text, "und den Stand danach."],
    );
    expect(parsed.fulltext).not.toContain("/Dokumente/");
    expect(parsed.embeddedFiles).toEqual([{ src: "/Dokumente/Bvwg/X/a.png" }]);
    expect(parsed.unknownElements).toEqual([]);
    expect(parsed.textFidelity).toBeUndefined();
  });

  test("a picture without an address still leaves its marker", () => {
    const parsed = parseXml(
      wrapped('<absatz ct="text">vor <binary /> nach</absatz>'),
    ).unwrap();
    expect(parsed.fulltext).toBe(`vor ${IMAGE_PLACEHOLDER.text} nach`);
    expect(parsed.embeddedFiles).toEqual([{ src: undefined }]);
  });

  test("what stands beside the address is read after the marker", () => {
    const parsed = parseXml(
      wrapped(
        '<absatz ct="text"><binary nr="1"><src>/a/1.png</src><beschreibung>Abbildung 1</beschreibung></binary> danach</absatz>',
      ),
    ).unwrap();
    expect(parsed.fulltext).toBe(
      `${IMAGE_PLACEHOLDER.text} Abbildung 1 danach`,
    );
    expect(parsed.embeddedFiles).toEqual([{ src: "/a/1.png" }]);
    expect(parsed.unknownElements).toEqual(["beschreibung"]);
    expect(parsed.textFidelity).toBeUndefined();
  });

  test.each([
    ["<absatz>eins</absatz><absatz>zwei</absatz>", "eins zwei"],
    ["eins<absatz>zwei</absatz>drei", "eins zwei drei"],
    ["<liste>eins</liste><liste>zwei</liste>", "eins zwei"],
    ["eins<abstand />zwei", "eins zwei"],
    ["ei<b>ns</b>", "eins"],
  ])("blocks beside the address keep apart: %s", (beside, text) => {
    const parsed = parseXml(
      wrapped(
        `<absatz ct="text"><binary><src>/a/1.png</src>${beside}</binary></absatz>`,
      ),
    ).unwrap();
    expect(parsed.fulltext).toBe(`${IMAGE_PLACEHOLDER.text} ${text}`);
    expect(parsed.textFidelity).toBeUndefined();
  });

  test("an address outside a picture is an unknown element that keeps its text", () => {
    const parsed = parseXml(
      wrapped('<absatz ct="text">vor <src>/a/1.png</src> nach</absatz>'),
    ).unwrap();
    expect(parsed.fulltext).toBe("vor /a/1.png nach");
    expect(parsed.embeddedFiles).toEqual([]);
    expect(parsed.unknownElements).toEqual(["src"]);
  });
});

describe("RIS spacing, optional hyphens and lists", () => {
  test("a protected space keeps two words apart", () => {
    const parsed = parseXml(
      wrapped('<absatz ct="text">§<nbsp />5 und Dr.<nbsp />X</absatz>'),
    ).unwrap();
    expect(parsed.fulltext).toBe("§ 5 und Dr. X");
    expect(parsed.unknownElements).toEqual([]);
  });

  test("an optional hyphen leaves its word whole", () => {
    const parsed = parseXml(
      wrapped('<absatz ct="text">Ent<bdash />scheidung</absatz>'),
    ).unwrap();
    expect(parsed.fulltext).toBe("Entscheidung");
    expect(parsed.unknownElements).toEqual([]);
  });

  test("lettered lists and enumerations read as numbered lists do", () => {
    const items =
      '<listelem ct="text"><symbol>a)</symbol>eins</listelem><listelem ct="text"><symbol>b)</symbol>zwei</listelem>';
    const read = (name: string) =>
      parseXml(
        wrapped(
          `<absatz ct="text">vor:</absatz><liste><${name}>${items}</${name}></liste>`,
        ),
      ).unwrap();
    const known = read("ziffernliste");
    for (const name of ["literaliste", "aufzaehlung"]) {
      expect(read(name)).toEqual(known);
    }
  });
});

describe("RIS markup read as text", () => {
  test("empty character elements print their character", async () => {
    const ogh = textOf(
      (await parseFixture("at-ris-ogh-strafsache")).documentAst.blocks,
    );
    expect(ogh).toContain("Hv 6/11i-39");
    const vwgh = textOf(
      (await parseFixture("at-ris-vwgh-randnummern")).documentAst.blocks,
    );
    expect(vwgh).toContain("Art. 133 Abs. 4 B-VG");
    const noe = textOf(
      (await parseFixture("at-ris-lvwg-noe")).documentAst.blocks,
    );
    expect(noe).toContain("GmbH & Co KG");
    const verg = textOf(
      (await parseFixture("at-ris-verg-bva")).documentAst.blocks,
    );
    expect(verg).toContain("von < 350 bzw.");
    const sachwalter = textOf(
      (await parseFixture("at-ris-ogh-sachwalter")).documentAst.blocks,
    );
    expect(sachwalter).toContain("Einsichts- und Urteilsfähigkeit");
    expect(sachwalter).toContain("Morbus-Down");
  });

  test("a tab after a number keeps the number apart from the text and moves sequential margin numbers into structure", async () => {
    const blocks = (await parseFixture("at-ris-vwgh-randnummern")).documentAst
      .blocks;
    const numbered = blocks.filter(
      (block) => block.type === "paragraph" && block.number !== undefined,
    );
    expect(numbered).toHaveLength(10);
    expect(textOf(blocks)).toContain(
      "Mit dem nunmehr angefochtenen Erkenntnis",
    );
    const single = parseXml(
      wrapped('<absatz ct="text">1<tab/>Einzelzeile</absatz>'),
    ).unwrap();
    expect(single.documentAst.blocks[0]?.plainText).toBe("1 Einzelzeile");
  });

  test("a superscript stays a superscript inline", async () => {
    const blocks = (await parseFixture("at-ris-ogh-strafsache")).documentAst
      .blocks;
    const block = blocks.find(({ plainText }) =>
      plainText.includes("WK2 § 201 Rz 3"),
    );
    expect(block?.type).toBe("paragraph");
    expect(block?.type === "paragraph" && inlineTypes(block.inlines)).toContain(
      "superscript",
    );
  });

  test("underline and italic survive as inlines", async () => {
    const blocks = (await parseFixture("at-ris-ogh-sachwalter")).documentAst
      .blocks;
    const types = blocks.flatMap((block) =>
      block.type === "paragraph" ? inlineTypes(block.inlines) : [],
    );
    expect(types).toContain("underline");
    expect(types).toContain("italic");
  });

  test("a list item is a paragraph of its own, label apart from text", async () => {
    const parsed = await parseFixture("at-ris-verg-liste");
    const texts = parsed.documentAst.blocks.map(({ plainText }) => plainText);
    const items = texts.filter((text) => /^\d\. [A-Z]/u.test(text));
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(texts.some((text) => /\d\.[A-Z]/u.test(text))).toBe(false);
  });

  test("a letter-spaced word reads as a word", async () => {
    const texts = (
      await parseFixture("at-ris-bks-gesperrt")
    ).documentAst.blocks.map(({ plainText }) => plainText);
    expect(texts).toContain("BESCHEID");
    expect(texts).not.toContain("B E S C H E I D");
  });

  test("publisher paragraph breaks delimit a transcript's paragraphs", async () => {
    const blocks = (await parseFixture("at-ris-umse-abstand")).documentAst
      .blocks;
    expect(blocks.length).toBeLessThan(600);
    expect(textOf(blocks)).toContain(
      "Es ist eine Bestätigung von einem Zivilingenieur einschlägiger Fachrichtung vorzulegen, dass durch die vorliegende Typenprüfung",
    );
  });

  test("a document of one absatz per paragraph keeps its paragraphs", async () => {
    const blocks = (await parseFixture("at-ris-ogh-sachwalter")).documentAst
      .blocks;
    const xml = await fixtureXml("at-ris-ogh-sachwalter");
    const absaetze = xml.split("<absatz").length - 1;
    // Header and footer each print a few lines; the body is not merged.
    expect(blocks.length).toBeGreaterThan(absaetze / 2);
  });

  test("each entry of a register section stays a paragraph of its own", async () => {
    const xml = await fixtureXml("at-ris-justiz-headnote");
    const $ = load(xml, { xml: true });
    const entries = $('absatz[ct="entscheidungstexte"]')
      .toArray()
      .filter((element) => $(element).text().trim() !== "");
    const parsed = parseXml(xml).unwrap();
    expect(parsed.sections["entscheidungstexte"]?.split("\n\n")).toHaveLength(
      entries.length,
    );
    const texts = parsed.documentAst.blocks.map(({ plainText }) => plainText);
    expect(
      texts.filter((text) => text.startsWith("nur T1; nur: Es sei denn")),
    ).toEqual([
      "nur T1; nur: Es sei denn, dem übertragenden Gericht käme zur Entscheidung eine besondere Sachkenntnis zu. (T4)",
    ]);
  });
});

describe("RIS text fidelity", () => {
  const contentOf = (xml: string) => {
    const $ = load(xml, { xml: true });
    const content = $("nutzdaten").first().get(0);
    if (content === undefined) {
      throw new Error("fixture has no nutzdaten");
    }
    return content;
  };

  test.each(FIXTURES)(
    "%s: the reading carries every printed character",
    async (name) => {
      const content = contentOf(await fixtureXml(name));
      expect(
        risTextFidelity(content, readRisContent(content).items),
      ).toBeUndefined();
      expect((await parseFixture(name)).textFidelity).toBeUndefined();
    },
  );

  test("a dropped item is counted with the characters it carried", () => {
    const content = contentOf(
      wrapped(
        '<absatz ct="text">eins</absatz><absatz ct="text">zwei<gdash/>drei</absatz>',
      ),
    );
    const { items } = readRisContent(content);
    expect(risTextFidelity(content, items)).toBeUndefined();
    expect(risTextFidelity(content, items.slice(0, 1))).toEqual({
      status: "mismatch",
      missingChars: "zwei-drei".length,
      extraChars: 0,
      firstDifferenceAt: "eins".length,
    });
  });

  test("a dropped character element is counted", () => {
    const content = contentOf(wrapped('<absatz ct="text">a<amp/>b</absatz>'));
    const [item] = readRisContent(content).items;
    if (item?.type !== "paragraph") {
      throw new Error("expected a paragraph");
    }
    const withoutAmp = {
      ...item,
      inlines: item.inlines.filter(
        (inline) => !(inline.type === "text" && inline.text === "&"),
      ),
    };
    expect(risTextFidelity(content, [withoutAmp])).toEqual({
      status: "mismatch",
      missingChars: 1,
      extraChars: 0,
      firstDifferenceAt: 1,
    });
  });

  test("an added character is counted", () => {
    const content = contentOf(wrapped('<absatz ct="text">abc</absatz>'));
    const [item] = readRisContent(content).items;
    if (item?.type !== "paragraph") {
      throw new Error("expected a paragraph");
    }
    const added = {
      ...item,
      inlines: [...item.inlines, { type: "text" as const, text: " xy" }],
    };
    expect(risTextFidelity(content, [added])).toEqual({
      status: "mismatch",
      missingChars: 0,
      extraChars: 2,
      firstDifferenceAt: "abc".length,
    });
  });

  // Equal character counts are not a match: the order is part of the text.
  test("words read in another order are reordered, not a match", () => {
    const content = contentOf(
      wrapped(
        '<absatz ct="text">nicht</absatz><absatz ct="text">zulässig</absatz>',
      ),
    );
    const { items } = readRisContent(content);
    expect(risTextFidelity(content, items.toReversed())).toEqual({
      status: "reordered",
      missingChars: 0,
      extraChars: 0,
      firstDifferenceAt: 0,
    });
  });

  test("inline runs outside a paragraph stay one paragraph", () => {
    const { items } = readRisContent(
      contentOf(wrapped("vor <b>mitten</b> nach<abstand/>danach")),
    );
    expect(items.map((item) => item.type)).toEqual([
      "paragraph",
      "break",
      "paragraph",
    ]);
  });

  test("text the reader cannot place is stored with a marker, not refused", () => {
    const parsed = parseXml(
      wrapped('<absatz ct="text">sichtbar</absatz><abstand>verloren</abstand>'),
    ).unwrap();
    expect(parsed.documentAst.blocks.map(({ plainText }) => plainText)).toEqual(
      ["sichtbar"],
    );
    expect(parsed.textFidelity).toEqual({
      status: "mismatch",
      missingChars: "verloren".length,
      extraChars: 0,
      firstDifferenceAt: "sichtbar".length,
    });
  });

  test("a document with no text is refused", () => {
    expect(parseXml(wrapped("   ")).isErr()).toBe(true);
  });

  test("bordered table inside a cell keeps inner words in reading order", () => {
    const parsed = parseXml(
      wrapped(
        `<table style="border: solid 1px black">
          <tr>
            <td><absatz ct="text">Außen</absatz>
              <table style="border: solid 1px black">
                <tr><td><absatz>Innen A</absatz></td><td><absatz>Innen B</absatz></td></tr>
                <tr><td><absatz>Innen C</absatz></td><td><absatz>Innen D</absatz></td></tr>
              </table>
            </td>
            <td><absatz>Rechts 1</absatz></td>
          </tr>
          <tr><td><absatz>Unten L</absatz></td><td><absatz>Unten R</absatz></td></tr>
        </table>`,
      ),
    ).unwrap();
    expect(parsed.textFidelity).toBeUndefined();
    const table = parsed.documentAst.blocks.find((b) => b.type === "table");
    expect(table).toBeDefined();
    expect(table?.plainText).toContain("Außen");
    expect(table?.plainText).toContain("Innen A");
    expect(table?.plainText).toContain("Innen D");
  });

  test("caption directly in a bordered table becomes its own paragraph before the table", () => {
    const parsed = parseXml(
      wrapped(
        `<table style="border: solid 1px black">
          <caption>Tabellenüberschrift</caption>
          <tr><td><absatz ct="text">A1</absatz></td><td><absatz>B1</absatz></td></tr>
          <tr><td><absatz>A2</absatz></td><td><absatz>B2</absatz></td></tr>
        </table>`,
      ),
    ).unwrap();
    expect(parsed.textFidelity).toBeUndefined();
    expect(parsed.documentAst.blocks.map((b) => b.type)).toEqual([
      "paragraph",
      "table",
    ]);
    expect(parsed.documentAst.blocks[0]?.plainText).toBe("Tabellenüberschrift");
  });

  test("loose text or absatz directly in a bordered table is never lost", () => {
    const parsed = parseXml(
      wrapped(
        `<table style="border: solid 1px black">
          <absatz ct="text">Vortext</absatz>
          <tr><td><absatz>A1</absatz></td><td><absatz>B1</absatz></td></tr>
          Loses Wort dazwischen
          <tr><td><absatz>A2</absatz></td><td><absatz>B2</absatz></td></tr>
        </table>`,
      ),
    ).unwrap();
    expect(parsed.textFidelity).toBeUndefined();
    expect(parsed.fulltext).toContain("Vortext");
    expect(parsed.fulltext).toContain("Loses Wort dazwischen");
    expect(parsed.fulltext).toContain("A2");
  });

  describe("blocksTextFidelity shared stored-text comparison", () => {
    const paragraph = (
      inlines: Inline[],
      plainText = projectPlainText(inlines),
    ): Block => ({
      id: "b1",
      anchorId: "p-1",
      type: "paragraph",
      inlines,
      plainText,
    });
    const sup = (text: string): Inline => ({
      type: "superscript",
      children: [{ type: "text", text }],
    });
    const sub = (text: string): Inline => ({
      type: "subscript",
      children: [{ type: "text", text }],
    });

    test.each([
      [
        "a power",
        "Wert 106 Euro",
        [
          { type: "text", text: "Wert 10" } as const,
          sup("6"),
          { type: "text", text: " Euro" } as const,
        ],
      ],
      [
        "a negative power",
        "Wert 10-3 Euro",
        [
          { type: "text", text: "Wert 10" } as const,
          sup("-3"),
          { type: "text", text: " Euro" } as const,
        ],
      ],
      [
        "a Unicode power",
        "Wert 10\u2076 Euro",
        [{ type: "text", text: "Wert 10\u2076 Euro" } as const],
      ],
      [
        "a raised note sign behind a number",
        "im Jahr 20123 und",
        [
          { type: "text", text: "im Jahr 2012" } as const,
          sup("3"),
          { type: "text", text: " und" } as const,
        ],
      ],
      [
        "a raised note sign behind a word",
        "laut Gutachten1) und",
        [
          { type: "text", text: "laut Gutachten" } as const,
          sup("1)"),
          { type: "text", text: " und" } as const,
        ],
      ],
      [
        "a lowered sign",
        "CO2 und 102",
        [
          { type: "text", text: "CO" } as const,
          sub("2"),
          { type: "text", text: " und 10" } as const,
          sub("2"),
        ],
      ],
      [
        "a caret the document itself prints",
        "Wert 10^6 Euro",
        [{ type: "text", text: "Wert 10^6 Euro" } as const],
      ],
    ])(
      "accepts %s when stored text matches projection",
      (_kind, printed, inlines) => {
        expect(
          blocksTextFidelity(printed, [paragraph(inlines)]),
        ).toBeUndefined();
      },
    );

    test("the first difference is counted in code points, as the counts are", () => {
      expect(
        blocksTextFidelity("\u{1F600}A", [
          paragraph([{ type: "text", text: "\u{1F600}B" }]),
        ]),
      ).toMatchObject({ firstDifferenceAt: 1 });
    });

    test("reports a table cell whose stored plainText drops the caret", () => {
      const inlines: Inline[] = [{ type: "text", text: "10" }, sup("6")];
      const table = (plainText: string): Block => ({
        id: "b1",
        anchorId: "t-1",
        type: "table",
        rows: [[{ inlines, plainText }]],
        plainText,
      });
      expect(blocksTextFidelity("106", [table("10^6")])).toBeUndefined();
      expect(blocksTextFidelity("106", [table("106")])).toEqual({
        status: "mismatch",
        missingChars: 1,
        extraChars: 0,
        firstDifferenceAt: 2,
      });
    });

    test("reports a lost digit of the power", () => {
      expect(
        blocksTextFidelity("Wert 106 Euro", [
          paragraph([{ type: "text", text: "Wert 10 Euro" }]),
        ]),
      ).toEqual({
        status: "mismatch",
        missingChars: 1,
        extraChars: 0,
        firstDifferenceAt: 6,
      });
    });

    test("reports 10^6 stored as 106 when the stored plainText drops the caret", () => {
      const power: Inline[] = [
        { type: "text", text: "Wert 10" },
        sup("6"),
        { type: "text", text: " Euro" },
      ];
      expect(
        blocksTextFidelity("Wert 106 Euro", [
          paragraph(power, "Wert 106 Euro"),
        ]),
      ).toEqual({
        status: "mismatch",
        missingChars: 1,
        extraChars: 0,
        firstDifferenceAt: 6,
      });
    });

    test("reports a lost printed caret and an unbacked added caret", () => {
      expect(
        blocksTextFidelity("Wert 10^6 Euro", [
          paragraph([{ type: "text", text: "Wert 106 Euro" }]),
        ]),
      ).toEqual({
        status: "mismatch",
        missingChars: 1,
        extraChars: 0,
        firstDifferenceAt: 6,
      });
      expect(
        blocksTextFidelity("Wert 106 Euro", [
          paragraph([{ type: "text", text: "Wert 10^6 Euro" }]),
        ]),
      ).toEqual({
        status: "mismatch",
        missingChars: 0,
        extraChars: 1,
        firstDifferenceAt: 6,
      });
    });

    test("reports a lost word beside a power with exact loss count", () => {
      expect(
        blocksTextFidelity("Wert 106 Euro gezahlt", [
          paragraph([
            { type: "text", text: "Wert 10" },
            sup("6"),
            { type: "text", text: " gezahlt" },
          ]),
        ]),
      ).toEqual({
        status: "mismatch",
        missingChars: 4,
        extraChars: 0,
        firstDifferenceAt: 7,
      });
    });
  });
});
