import { describe, expect, test } from "bun:test";

import { parseEchrDecisionDocx } from "@stll/case-law-parsers/coe-echr";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { structureFidelityIn } from "@stll/case-law-parsers/structure-fidelity";
import { ZipArchive } from "@stll/docx-core/zip";
import { withStableBlockAnchors } from "@stll/legal-ast/stable-block-anchors";

import { docxParagraphs } from "@/api/handlers/case-law/ingestion/retention/sources/docx-paragraphs";

const WORD_NAMESPACE =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const wordPackage = async (
  body: string,
  parts: Record<string, string> = {},
) => {
  const zip = new ZipArchive();
  zip.set(
    "word/document.xml",
    `<w:document ${WORD_NAMESPACE}><w:body>${body}</w:body></w:document>`,
  );
  for (const [part, xml] of Object.entries(parts)) {
    zip.set(`word/${part}.xml`, xml);
  }
  return await zip.generate({ compression: "store" });
};

const paragraph = (text: string, properties = "") =>
  `<w:p><w:pPr>${properties}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;

const parseDocx = guardParser(parseEchrDecisionDocx);
const parse = async (docx: Uint8Array, itemId: string) =>
  await parseDocx({
    docx,
    itemId,
    sourceUrl: `https://hudoc.echr.coe.int/?i=${itemId}`,
    caseNumber: "40160/12",
    court: "European Court of Human Rights",
  });

const parseRecording = async (filename: string, itemId: string) =>
  (
    await parse(
      await Bun.file(
        new URL(`__fixtures__/coe-echr/${filename}.docx`, import.meta.url),
      ).bytes(),
      itemId,
    )
  ).unwrap();

describe("HUDOC decision structure", () => {
  test("restarts numbering at explicit section and page boundaries", async () => {
    const ref = (label: string, id: number) =>
      `<w:r><w:t>${label}</w:t><w:footnoteReference w:id="${id}"/></w:r>`;
    const section = `<w:sectPr><w:footnotePr><w:numStart w:val="3"/><w:numRestart w:val="eachSect"/></w:footnotePr></w:sectPr>`;
    const finalSection = `<w:sectPr><w:footnotePr><w:numStart w:val="5"/><w:numRestart w:val="eachPage"/></w:footnotePr></w:sectPr>`;
    const docx = await wordPackage(
      `<w:p>${ref("Opening", 1)}</w:p><w:p><w:pPr>${section}</w:pPr>${ref("End of section", 2)}</w:p>
       <w:p>${ref("Second section", 3)}<w:r><w:br w:type="page"/></w:r>${ref("Next page", 4)}</w:p>${finalSection}`,
      {
        footnotes: `<w:footnotes ${WORD_NAMESPACE}>${[1, 2, 3, 4]
          .map(
            (id) =>
              `<w:footnote w:id="${id}">${paragraph(`Note ${id}`)}</w:footnote>`,
          )
          .join("")}</w:footnotes>`,
      },
    );
    const { documentAst } = (await parse(docx, "001-181821")).unwrap();
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "Opening[3]",
      "End of section[4]",
      "Second section[5]\nNext page[5]",
      "Note 1",
      "Note 2",
      "Note 3",
      "Note 4",
    ]);
  });

  test("a custom endnote mark leaves the automatic reference counter unchanged", async () => {
    const docx = await wordPackage(
      '<w:p><w:r><w:t>Amount</w:t><w:endnoteReference w:id="7" w:customMarkFollows="1"/><w:t>*</w:t></w:r><w:r><w:t> and costs</w:t><w:endnoteReference w:id="2"/></w:r></w:p>',
      {
        endnotes: `<w:endnotes ${WORD_NAMESPACE}><w:endnote w:id="2">${paragraph("Costs note")}</w:endnote><w:endnote w:id="7">${paragraph("Amount note")}</w:endnote></w:endnotes>`,
      },
    );
    const { documentAst } = (await parse(docx, "001-181821")).unwrap();
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "Amount* and costs[1]",
      "Amount note",
      "Costs note",
    ]);
    expect(
      documentAst.blocks.flatMap((block) =>
        block.type === "paragraph" && block.note !== undefined
          ? [block.note.label]
          : [],
      ),
    ).toEqual(["*", "1"]);
  });

  test("a visible symbol can be the custom endnote mark", async () => {
    const docx = await wordPackage(
      '<w:p><w:r><w:t>Amount</w:t><w:endnoteReference w:id="7" w:customMarkFollows="1"/><w:sym w:char="2605"/></w:r><w:r><w:t> and costs</w:t><w:endnoteReference w:id="2"/></w:r></w:p>',
      {
        endnotes: `<w:endnotes ${WORD_NAMESPACE}><w:endnote w:id="7">${paragraph("Amount note")}</w:endnote><w:endnote w:id="2">${paragraph("Costs note")}</w:endnote></w:endnotes>`,
      },
    );
    const { documentAst } = (await parse(docx, "001-181821")).unwrap();
    expect(documentAst.blocks).toMatchObject([
      { plainText: "Amount★ and costs[1]" },
      { note: { label: "★" } },
      { note: { label: "1" } },
    ]);
  });

  test("footnotes use decimalZero and restart at an inherited page break", async () => {
    const ref = (id: number) =>
      `<w:r><w:t>Reference ${id}</w:t><w:footnoteReference w:id="${id}"/></w:r>`;
    const docx = await wordPackage(
      `<w:p>${ref(1)}${ref(2)}</w:p><w:p><w:pPr><w:pStyle w:val="Paged"/></w:pPr>${ref(3)}</w:p>`,
      {
        styles: `<w:styles ${WORD_NAMESPACE}><w:style w:styleId="Paged"><w:basedOn w:val="PageBase"/></w:style><w:style w:styleId="PageBase"><w:pPr><w:pageBreakBefore/></w:pPr></w:style></w:styles>`,
        settings: `<w:settings ${WORD_NAMESPACE}><w:footnotePr><w:numFmt w:val="decimalZero"/><w:numRestart w:val="eachPage"/></w:footnotePr></w:settings>`,
        footnotes: `<w:footnotes ${WORD_NAMESPACE}>${[1, 2, 3].map((id) => `<w:footnote w:id="${id}">${paragraph(`Footnote ${id}`)}</w:footnote>`).join("")}</w:footnotes>`,
      },
    );
    expect(
      (await parse(docx, "001-181821")).unwrap().documentAst.blocks,
    ).toMatchObject([
      { plainText: "Reference 1[01]Reference 2[02]" },
      { plainText: "Reference 3[01]" },
      { note: { label: "01" } },
      { note: { label: "02" } },
      { note: { label: "01" } },
    ]);
  });

  test("an unsupported note format yields a diagnostic with the judgment intact", async () => {
    const docx = await wordPackage(
      '<w:p><w:r><w:t>Reference</w:t><w:footnoteReference w:id="1"/></w:r></w:p>',
      {
        settings: `<w:settings ${WORD_NAMESPACE}><w:footnotePr><w:numFmt w:val="unrecognized"/></w:footnotePr></w:settings>`,
        footnotes: `<w:footnotes ${WORD_NAMESPACE}><w:footnote w:id="1">${paragraph("Retained note")}</w:footnote></w:footnotes>`,
      },
    );
    expect((await parse(docx, "001-181821")).unwrap()).toMatchObject({
      documentAst: {
        blocks: [{ plainText: "Reference[1]" }, { plainText: "Retained note" }],
      },
      diagnostics: [
        {
          type: "unsupported-note-number-format",
          noteKind: "footnote",
          format: "unrecognized",
        },
      ],
    });
  });

  test("inherits numbering and honors both explicit and default restart rules", async () => {
    const para = '<w:pStyle w:val="JuPara"/>';
    const upper = '<w:numPr><w:numId w:val="1"/></w:numPr>';
    const other =
      '<w:pStyle w:val="ECHRPara"/><w:numPr><w:ilvl w:val="2"/></w:numPr>';
    const deepest =
      '<w:pStyle w:val="ECHRPara"/><w:numPr><w:ilvl w:val="3"/></w:numPr>';
    const docx = await wordPackage(
      paragraph("First", para) +
        paragraph("Another", other) +
        paragraph("Deep", deepest) +
        paragraph("Next tier", upper) +
        paragraph("Deep after a higher tier", deepest) +
        paragraph("Second", para) +
        paragraph("Again", other) +
        paragraph("Third", para) +
        paragraph("Continued", other),
      {
        styles: `<w:styles ${WORD_NAMESPACE}>
          <w:style w:styleId="JuPara"><w:basedOn w:val="BodyBase"/></w:style>
          <w:style w:styleId="ECHRPara"><w:basedOn w:val="BodyBase"/></w:style>
          <w:style w:styleId="BodyBase"><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
        </w:styles>`,
        numbering: `<w:numbering ${WORD_NAMESPACE}><w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:numFmt w:val="none"/></w:lvl>
          <w:lvl w:ilvl="1"><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/><w:lvlRestart w:val="0"/></w:lvl>
          <w:lvl w:ilvl="2"><w:numFmt w:val="decimal"/><w:lvlText w:val="%3."/></w:lvl>
          <w:lvl w:ilvl="3"><w:numFmt w:val="decimal"/><w:lvlText w:val="%4."/><w:lvlRestart w:val="2"/></w:lvl>
        </w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
      },
    );
    const { documentAst } = (await parse(docx, "001-181821")).unwrap();
    expect(
      documentAst.blocks.flatMap((block) =>
        block.type === "paragraph" ? [[block.number, block.plainText]] : [],
      ),
    ).toEqual([
      [1, "First"],
      [1, "Another"],
      [1, "Deep"],
      [undefined, "Next tier"],
      [1, "Deep after a higher tier"],
      [2, "Second"],
      [1, "Again"],
      [3, "Third"],
      [1, "Continued"],
    ]);
  });

  test("Word numbering accepts a leading plus and XML whitespace in integer attributes", async () => {
    const props = (id: number) =>
      `<w:pStyle w:val="JuPara"/><w:numPr><w:numId w:val="${id}"/></w:numPr>`;
    const docx = await wordPackage(
      paragraph("First", props(1)) +
        paragraph("Second", props(1)) +
        paragraph("Override", props(2)) +
        paragraph("Continued override", props(2)),
      {
        numbering: `<w:numbering ${WORD_NAMESPACE}><w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="+5"/><w:lvlText w:val="%1."/></w:lvl>
        </w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        <w:num w:numId="2"><w:abstractNumId w:val="0"/>
          <w:lvlOverride w:ilvl="&#x9; 0 &#xA;"><w:startOverride w:val="&#x9; +12 &#xD;&#xA;"/></w:lvlOverride>
        </w:num></w:numbering>`,
      },
    );
    const { documentAst } = (await parse(docx, "001-181821")).unwrap();
    expect(documentAst.blocks).toMatchObject([
      { type: "paragraph", number: 5, plainText: "First" },
      { type: "paragraph", number: 6, plainText: "Second" },
      { type: "paragraph", number: 12, plainText: "Override" },
      { type: "paragraph", number: 13, plainText: "Continued override" },
    ]);
  });

  test("the abstract level's paragraph style binding takes precedence over inherited depth", async () => {
    const docx = await wordPackage(
      paragraph("Binding", '<w:pStyle w:val="JuPara"/>'),
      {
        styles: `<w:styles ${WORD_NAMESPACE}>
        <w:style w:styleId="JuPara"><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
        numbering: `<w:numbering ${WORD_NAMESPACE}><w:abstractNum w:abstractNumId="0">
        <w:lvl w:ilvl="0"><w:lvlText w:val="%1."/></w:lvl>
        <w:lvl w:ilvl="1"><w:pStyle w:val="JuPara"/><w:start w:val="12"/><w:lvlText w:val="%2."/></w:lvl>
      </w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
      },
    );
    expect(
      (await parse(docx, "001-181821")).unwrap().documentAst.blocks,
    ).toMatchObject([{ type: "paragraph", number: 12, plainText: "Binding" }]);
  });

  test("a conflicting literal and generated number preserves the text and emits a diagnostic", async () => {
    const props =
      '<w:pStyle w:val="JuPara"/><w:numPr><w:numId w:val="1"/></w:numPr>';
    const docx = await wordPackage(
      paragraph("17. Disputed numbering", props) +
        paragraph("2. Matching numbering", props),
      {
        numbering: `<w:numbering ${WORD_NAMESPACE}><w:abstractNum w:abstractNumId="0">
        <w:lvl w:ilvl="0"><w:lvlText w:val="%1."/></w:lvl>
      </w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
      },
    );
    const parsed = (await parse(docx, "001-181821")).unwrap();
    expect(parsed.documentAst.blocks).toMatchObject([
      {
        type: "paragraph",
        number: undefined,
        plainText: "17. Disputed numbering",
      },
      { type: "paragraph", number: 2, plainText: "Matching numbering" },
    ]);
    expect(parsed).toHaveProperty("diagnostics", [
      { type: "paragraph-number-conflict", literal: 17, generated: 1 },
    ]);
  });

  test("retains the independent visible paragraph projection with revisions and text boxes", async () => {
    const docx = await wordPackage(`<w:p><w:r><w:t>Body</w:t></w:r>
      <w:r><w:rPr><w:vanish/></w:rPr><w:t>Hidden</w:t></w:r>
      <w:moveFrom><w:r><w:t>Withdrawn</w:t></w:r></w:moveFrom>
      <w:moveTo><w:r><w:t> text</w:t><w:sym w:char="2605"/></w:r></w:moveTo>
      <w:r><w:drawing><d:shape xmlns:d="urn:shape"><w:txbxContent>${paragraph("Inset")}</w:txbxContent></d:shape></w:drawing></w:r>
      </w:p>`);
    const { documentAst } = (await parse(docx, "001-181821")).unwrap();
    const expected = ["Body text★", "Inset"];
    expect(await docxParagraphs(docx, "word-visible")).toEqual(expected);
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual(
      expected,
    );
  });

  test("the visible projection honors inherited character hiding and selects one alternate", async () => {
    const styledRun = (label: string, override = "") =>
      `<w:r><w:rPr><w:rStyle w:val="InheritedHidden"/>${override}</w:rPr><w:t>${label}</w:t></w:r>`;
    const alternate = (branches: string) =>
      `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:custom="urn:unsupported">${branches}</mc:AlternateContent>`;
    const docx = await wordPackage(
      [
        `<w:p>${styledRun("Hidden")} ${styledRun("Visible", '<w:vanish w:val="false"/>')}</w:p>`,
        alternate(
          `<mc:Choice Requires="custom">${paragraph("Unsupported")}</mc:Choice><mc:Choice Requires="wps w">${paragraph("First supported")}</mc:Choice><mc:Choice Requires="w">${paragraph("Second supported")}</mc:Choice><mc:Fallback>${paragraph("Unused fallback")}</mc:Fallback>`,
        ),
        alternate(
          `<mc:Choice Requires="custom">${paragraph("Another unsupported")}</mc:Choice><mc:Fallback>${paragraph("Used fallback")}</mc:Fallback>`,
        ),
      ].join(""),
      {
        styles: `<w:styles ${WORD_NAMESPACE}>
        <w:style w:type="character" w:styleId="HiddenBase"><w:rPr><w:vanish/></w:rPr></w:style>
        <w:style w:type="character" w:styleId="InheritedHidden"><w:basedOn w:val="HiddenBase"/></w:style>
      </w:styles>`,
      },
    );
    const expected = ["Visible", "First supported", "Used fallback"];
    expect(
      (await parse(docx, "001-181821"))
        .unwrap()
        .documentAst.blocks.map(({ plainText }) => plainText),
    ).toEqual(expected);
    expect(await docxParagraphs(docx, "word-visible")).toEqual(expected);
  });

  test("Word visibility follows namespace bindings for attributes", async () => {
    const alias = WORD_NAMESPACE.replace("xmlns:w=", "xmlns:word=");
    const docx = await wordPackage(
      `<w:p ${alias}>
        <w:r><w:rPr><w:rStyle word:val="InheritedHidden"/></w:rPr><w:t>Hidden style</w:t></w:r>
        <w:r><w:rPr><w:rStyle word:val="InheritedHidden"/><word:vanish xmlns:w="urn:foreign" w:val="1" word:val="off"/></w:rPr><w:t>Visible override</w:t><w:sym word:char="2605"/></w:r>
        <w:r><w:rPr><w:vanish word:val="0"/></w:rPr><w:t> and visible direct text</w:t></w:r>
      </w:p>`,
      {
        styles: `<word:styles ${alias}>
          <word:style word:type="character" word:styleId="HiddenBase"><word:rPr><word:vanish word:val="1"/></word:rPr></word:style>
          <word:style word:type="character" word:styleId="InheritedHidden"><word:basedOn word:val="HiddenBase"/></word:style>
        </word:styles>`,
      },
    );
    const expected = ["Visible override★ and visible direct text"];
    expect(
      (await parse(docx, "001-181821"))
        .unwrap()
        .documentAst.blocks.map(({ plainText }) => plainText),
    ).toEqual(expected);
    expect(await docxParagraphs(docx)).toEqual(["Hidden style"]);
    expect(await docxParagraphs(docx, "word-visible")).toEqual(expected);
  });

  test("numbered paragraphs keep their stable links after earlier insertions", async () => {
    const text = paragraph("1. The merits.", '<w:pStyle w:val="JuPara"/>');
    const before = (
      await parse(await wordPackage(text), "001-181821")
    ).unwrap();
    const after = (
      await parse(
        await wordPackage(paragraph("New introduction") + text),
        "001-181821",
      )
    ).unwrap();
    expect(
      withStableBlockAnchors(before.documentAst).blocks.at(0)?.anchorId,
    ).toBe("n1");
    expect(
      withStableBlockAnchors(after.documentAst).blocks.at(-1)?.anchorId,
    ).toBe("n1");
  });

  test("uses reference order and Word settings for footnotes", async () => {
    const references = (second: string) =>
      `<w:p><w:r><w:t>First</w:t><w:footnoteReference w:id="7"/><w:t> second</w:t><w:footnoteReference w:id="${second}"/></w:r></w:p>`;
    const parts = {
      footnotes: `<w:footnotes ${WORD_NAMESPACE}><w:footnote w:id="2">${paragraph("Second note")}</w:footnote><w:footnote w:id="7">${paragraph("First note")}</w:footnote></w:footnotes>`,
      settings: `<w:settings ${WORD_NAMESPACE}><w:footnotePr><w:numStart w:val="4"/><w:numFmt w:val="lowerRoman"/></w:footnotePr></w:settings>`,
    };
    const parsed = (
      await parse(await wordPackage(references("2"), parts), "001-181821")
    ).unwrap();
    expect(parsed.documentAst.blocks.map((block) => block.plainText)).toEqual([
      "First[iv] second[v]",
      "First note",
      "Second note",
    ]);
    expect(
      parsed.documentAst.blocks.flatMap((block) =>
        block.type === "paragraph" && block.note !== undefined
          ? [block.note.label]
          : [],
      ),
    ).toEqual(["iv", "v"]);
    const missing = await parse(
      await wordPackage(references("99"), parts),
      "001-181821",
    );
    expect(missing.isErr() ? missing.error.message : undefined).toContain(
      "unresolved footnote reference",
    );
  });

  test.each([
    {
      filename: "zubac-verified",
      itemId: "001-181821",
      history: ["PROCEDURE", "THE FACTS"],
      law: "THE LAW",
      ruling: "FOR THESE REASONS",
    },
    {
      filename: "zubac-fr",
      itemId: "001-182297",
      history: ["PROCÉDURE", "EN FAIT"],
      law: "EN DROIT",
      ruling: "PAR CES MOTIFS",
    },
  ])(
    "preserves printed sections and paragraph labels for $filename",
    async ({ filename, itemId, history, law, ruling }) => {
      const { documentAst, fulltext, sections } = await parseRecording(
        filename,
        itemId,
      );
      const major = documentAst.blocks
        .filter((block) => block.type === "heading" && block.level === 1)
        .map((block) => block.plainText);
      expect(major).toEqual(expect.arrayContaining([...history, law]));
      expect(major.some((text) => text.startsWith(ruling))).toBe(true);

      const labels = documentAst.blocks.flatMap((block) =>
        block.type === "paragraph" && block.number !== undefined
          ? [block.number]
          : [],
      );
      expect(labels).toEqual(
        Array.from({ length: 126 }, (_, index) => index + 1),
      );
      expect(fulltext).toMatch(/\n\n1\.\s/u);
      expect(sections.find(({ type }) => type === "ruling")?.title).toStartWith(
        ruling,
      );
    },
  );

  test("separates the published opinion and preserves its referenced footnotes", async () => {
    const { documentAst, fulltext, sections } = await parseRecording(
      "chamber-opinion",
      "001-230293",
    );
    expect(sections).toContainEqual(
      expect.objectContaining({ type: "history", title: "THE FACTS" }),
    );
    expect(sections).toContainEqual(
      expect.objectContaining({ type: "argumentation", title: "THE LAW" }),
    );
    const opinion = sections.find(({ type }) => type === "dissent");
    expect(opinion?.title).toContain("OPINION OF JUDGE SABATO");
    expect(opinion?.text).toContain("I. Introduction:");
    const notes = documentAst.blocks.flatMap((block) =>
      (block.type === "paragraph" || block.type === "table") &&
      block.note !== undefined
        ? [block.note]
        : [],
    );
    expect([...new Set(notes.map(({ label }) => label))]).toEqual(
      Array.from({ length: 21 }, (_, index) => String(index + 1)),
    );
    expect(fulltext).toContain("Arabic[1]");
  });

  test("preserves the multi-application judgment's table and endnote", async () => {
    const { documentAst } = await parseRecording("committee", "001-229920");
    const table = documentAst.blocks
      .filter((block) => block.type === "table")
      .find((block) => block.plainText.includes("Application"));
    expect(table?.plainText).toContain("Application");
    expect(table?.rows.length).toBeGreaterThan(1);
    expect(
      documentAst.blocks.some(
        (block) =>
          (block.type === "paragraph" || block.type === "table") &&
          block.note?.noteId?.startsWith("endnote-"),
      ),
    ).toBe(true);
  });

  test("recovers typed sections and literal paragraph labels in an older judgment", async () => {
    const { documentAst, sections } = await parseRecording("old", "001-57420");
    expect(sections).toContainEqual(
      expect.objectContaining({
        type: "argumentation",
        title: "AS TO THE LAW",
      }),
    );
    expect(
      documentAst.blocks.some(
        (block) =>
          block.type === "paragraph" &&
          block.role === "history" &&
          block.number === 1,
      ),
    ).toBe(true);
    expect(
      documentAst.blocks.some(
        (block) =>
          block.type === "paragraph" &&
          block.role === "dissent" &&
          block.number === 1,
      ),
    ).toBe(true);
  });

  test("keeps the cover date and the multiline recital in the French decision", async () => {
    const { documentAst } = await parseRecording("french-only", "001-229896");
    expect(documentAst.blocks).toContainEqual(
      expect.objectContaining({
        type: "heading",
        role: "decision-title",
        plainText: "11 janvier 2024",
      }),
    );
    const recital = documentAst.blocks.find(
      (block) =>
        block.type === "paragraph" &&
        block.role === "intro" &&
        block.plainText.includes("8 décembre 2017,"),
    );
    expect(recital?.plainText).toContain(
      "\nle courrier du conseil des requérants",
    );
    expect(recital?.plainText).toContain("\nles observations des parties,");
    expect(structureFidelityIn(documentAst.blocks, "fr")).toEqual([]);
  });

  test("refuses a response with no Word archive", async () => {
    const result = await parse(
      new TextEncoder().encode("<html>Document unavailable</html>"),
      "001-181821",
    );
    expect(result.isErr()).toBe(true);
    expect(result.isErr() ? result.error._tag : undefined).toBe(
      "EchrDocxParseError",
    );
  });
});
