import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { parseUkFclDecision as uncheckedParseUkFclDecision } from "@stll/case-law-parsers/uk-fcl";
import * as astValidation from "@stll/case-law-parsers/validate-ast";

import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";

const parseUkFclDecision = guardParser(uncheckedParseUkFclDecision);

const xml = await readFile(new URL("uk-fcl.xml", PARSER_FIXTURES_DIR), "utf-8");
const parse = (source = xml) =>
  parseUkFclDecision({
    xml: source,
    documentId: "d-00000000-0000-4000-8000-000000000001",
    sourceUrl:
      "https://caselaw.nationalarchives.gov.uk/d-00000000-0000-4000-8000-000000000001",
  });

describe("LegalDocML judgment", () => {
  test("preserves identity, source fields and citation origins while separating front matter", () => {
    const result = parse().unwrap();
    expect(result.caseNumber).toBe("[2026] UKSC 900001");
    expect(result.court).toBe("UKSC");
    expect(result.decisionDate).toBe("2026-01-02");
    expect(result.caseName).toBe("Invented Amber v Invented Birch");
    expect(result.judges).toEqual([
      { role: "panel-member", nameAsPrinted: "Justice Invented Cedar" },
    ]);
    expect(
      result.metadata.parties.map(({ name, role }) => ({ name, role })),
    ).toEqual([
      { name: "Invented Amber", role: "Appellant" },
      { name: "Invented Birch", role: "Respondent" },
    ]);
    expect(
      result.metadata.inlineReferences.map(
        ({ attributes }) =>
          attributes["{https://caselaw.nationalarchives.gov.uk/akn}origin"],
      ),
    ).toEqual(["parser", "TNA", "parser"]);
    expect(
      result.documentAst.blocks.find(({ id }) => id === "para_2"),
    ).toMatchObject({
      number: 2,
      role: "argumentation",
      plainText: "2. Compare Invented Grove and section 2.",
    });
    expect(result.fulltext).not.toContain("Invented Fir Solicitors");
    expect(result.metadata.images.reason).toBe("not_collected");
    expect(
      result.documentAst.blocks.find(
        (block) => block.type === "paragraph" && block.role === "counsel",
      )?.plainText,
    ).toContain("Invented Fir Solicitors");
    expect(parse().unwrap()).toEqual(result);
  });

  test("namespace prefixes do not change judgment structure or metadata", () => {
    const prefixed = xml
      .replaceAll("xmlns:uk=", "xmlns:fcl=")
      .replaceAll("uk:", "fcl:");
    expect(prefixed).not.toBe(xml);
    const expected = parse().unwrap();
    const actual = parse(prefixed).unwrap();
    expect(actual.documentAst).toEqual(expected.documentAst);
    expect(actual.metadata.xmlFields).toEqual(expected.metadata.xmlFields);
    expect(
      actual.metadata.inlineReferences.map(({ attributes }) => attributes),
    ).toEqual(
      expected.metadata.inlineReferences.map(({ attributes }) => attributes),
    );
  });

  test("unsafe rendered links retain their source attributes and text", () => {
    const unsafeHref = ["javascript", "alert(1)"].join(":");
    const unsafe = xml.replace(
      "https://caselaw.nationalarchives.gov.uk/uksc/2024/900003",
      () => unsafeHref,
    );
    const result = parse(unsafe).unwrap();
    expect(result.fulltext).toBe(parse().unwrap().fulltext);
    expect(JSON.stringify(result.documentAst)).not.toContain(unsafeHref);
    expect(result.metadata.inlineReferences.at(1)?.attributes["{}href"]).toBe(
      unsafeHref,
    );
  });

  test("CDATA and unstructured header text remain recoverable", () => {
    const source = xml
      .replace("<header>", "<header>Unstructured header text")
      .replace("synthetic-parser-1", "<![CDATA[synthetic-parser-1]]>");
    const result = parse(source).unwrap();
    expect(
      result.metadata.xmlFields[
        "{https://caselaw.nationalarchives.gov.uk/akn}parser"
      ],
    ).toEqual([{ text: "synthetic-parser-1", attributes: {} }]);
    expect(
      result.documentAst.blocks.map(({ plainText }) => plainText.trim()),
    ).toContain("Unstructured header text");
    expect(result.fulltext).toBe(parse().unwrap().fulltext);
  });

  test("malformed XML and missing authoritative fields produce typed failures", () => {
    for (const source of [
      xml.slice(0, -20),
      xml
        .replace("<akomaNtoso ", "<wrapper><akomaNtoso ")
        .replace("</akomaNtoso>", "</akomaNtoso></wrapper>"),
      xml.replace(/xmlns="[^"]+"/u, 'xmlns="urn:invalid"'),
      xml.replace("<uk:court>UKSC</uk:court>", ""),
      xml.replace('2026-01-02" name="judgment', '2026-02-30" name="judgment'),
    ]) {
      const result = parse(source);
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error._tag).toBe("ParseXmlError");
      }
    }
  });
});

const withBody = (body: string) =>
  xml.replace(
    /<judgmentBody>[\s\S]*<\/judgmentBody>/u,
    () => `<judgmentBody>${body}</judgmentBody>`,
  );

test.each(["1.", "(a)", "(i)", "A.", "(iv)"])(
  "preserves the complete paragraph label %s",
  (label) => {
    const source = withBody(
      `<paragraph eId="labelled"><num>${label}</num><content><p>The invented boundary remains blue.</p></content></paragraph>`,
    );
    const result = parse(source).unwrap();
    expect(result.fulltext).toBe(
      `${label} The invented boundary remains blue.`,
    );
    expect(
      result.documentAst.blocks.find(({ id }) => id === "labelled")?.plainText,
    ).toBe(result.fulltext);
  },
);

test("adjacent paragraphs, cells and list items retain their boundaries without indentation", () => {
  const source = withBody(
    '<paragraph eId="multi"><num>7.</num><content><p>First sentence.</p><p>Second sentence.</p><table><tr><td>Amber</td><td>Birch</td></tr><tr><td><p>Cedar</p><p>Dune</p></td><td>Elm</td></tr></table><blockList><item><num>(i)</num><p>First item.</p></item><item><num>(ii)</num><p>Second item.</p></item></blockList></content></paragraph>',
  );
  const result = parse(source).unwrap();
  expect(result.fulltext.split("\n\n")).toEqual([
    "7. First sentence.",
    "Second sentence.",
    "Amber",
    "Birch",
    "Cedar",
    "Dune",
    "Elm",
    "(i) First item.",
    "(ii) Second item.",
  ]);
  expect(new Set(result.documentAst.blocks.map(({ id }) => id)).size).toBe(
    result.documentAst.blocks.length,
  );
});

test("the shared validator reports complete output with degraded structure", () => {
  const source = withBody(
    '<paragraph eId="degraded"><num>(a)</num><p>Invented prose with no published heading.</p></paragraph>',
  );
  const result = parse(source).unwrap();
  const validation = astValidation.validateAndLog(
    { parser: "uk-fcl", caseNumber: result.caseNumber, language: "en" },
    {
      type: "paragraphs",
      paragraphs: [
        result.metadata.header ?? "",
        "(a) Invented prose with no published heading.",
      ],
    },
    result.documentAst.blocks,
  );
  expect(validation.ok).toBe(true);
  expect(validation.issues.map(({ code }) => code)).toContain("NO_HEADINGS");
});

test("explicit line breaks preserve word boundaries and inline formatting", () => {
  const source = withBody(
    '<paragraph eId="breaks"><p>First<br/><b>Second</b> and pre<i>fix</i>.</p></paragraph>',
  );
  const result = parse(source).unwrap();
  expect(result.fulltext).toBe("First\nSecond and prefix.");
  expect(
    result.documentAst.blocks
      .filter((block) => block.type === "paragraph")
      .find(({ id }) => id === "breaks")?.inlines,
  ).toContainEqual({
    type: "bold",
    children: [{ type: "text", text: "Second" }],
  });
});

test("continuation anchors cannot collide with published header or body identifiers", () => {
  const source = withBody(
    '<paragraph eId="p"><p>First invented point.</p><p>Second invented point.</p></paragraph><paragraph eId="p-2"><p>Third invented point.</p></paragraph>',
  ).replace("<header>", '<header><p eId="p-3">Invented header.</p>');
  const result = parse(source).unwrap();
  const ids = result.documentAst.blocks.map(({ id }) => id);
  expect(ids).toContain("p");
  expect(ids).toContain("p-2");
  expect(ids).toContain("p-3");
  expect(new Set(ids).size).toBe(ids.length);
  expect(
    result.documentAst.blocks.find(({ id }) => id === "p-2")?.plainText,
  ).toBe("Third invented point.");
});

test("a fallback anchor collision keeps the first block's numeric paragraph metadata", () => {
  const source = withBody(
    '<paragraph><num>1.</num><p>First invented point.</p></paragraph><paragraph eId="argumentation-0"><p>Second invented point.</p></paragraph>',
  ).replace(/<header>[\s\S]*?<\/header>/u, "");
  const result = parse(source).unwrap();
  expect(result.documentAst.blocks.at(0)).toMatchObject({
    type: "paragraph",
    number: 1,
    plainText: "1. First invented point.",
  });
  expect(result.documentAst.blocks.at(1)?.id).toBe("argumentation-0");
});

test("published conclusions follow the judgment body in the AST and fulltext", () => {
  const source = xml.replace(
    "</judgmentBody>",
    '</judgmentBody><conclusions><p eId="conclusion">The invented order takes effect tomorrow.</p></conclusions>',
  );
  const result = parse(source).unwrap();
  expect(result.documentAst.blocks.at(-1)).toMatchObject({
    id: "conclusion",
    role: "closing",
    plainText: "The invented order takes effect tomorrow.",
  });
  expect(
    result.fulltext.endsWith("The invented order takes effect tomorrow."),
  ).toBe(true);
  expect(
    result.documentAst.blocks.findIndex(({ id }) => id === "para_3"),
  ).toBeLessThan(
    result.documentAst.blocks.findIndex(({ id }) => id === "conclusion"),
  );
});

test("retention refuses unhandled published siblings outside the body", () => {
  const source = xml.replace(
    "</judgmentBody>",
    "</judgmentBody><conclusions><p>Invented final order.</p></conclusions><publisherExtra><p>Additional invented operative text.</p></publisherExtra>",
  );
  const result = parse(source);
  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error).toMatchObject({
      _tag: "ParseXmlError",
      message: "Unmapped LegalDocML judgment text",
    });
  }
});

describe("LegalDocML tribunal decision", () => {
  // A tribunal decision is `<judgment name="decision">`, dated by the work's
  // `decision` date rather than a `judgment` one.
  test("[2026] UKUT 79 (IAC) is read with its decision date", async () => {
    const tribunal = await readFile(
      new URL("uk-fcl-ukut-iac-2026-79.xml", PARSER_FIXTURES_DIR),
      "utf-8",
    );
    const result = parse(tribunal).unwrap();
    expect(result.caseNumber).toBe("[2026] UKUT 79 (IAC)");
    expect(result.court).toBe("UKUT-IAC");
    expect(result.decisionType).toBe("decision");
    expect(result.decisionDate).toBe("2025-09-11");
    expect(result.documentAst.blocks.length).toBeGreaterThan(200);
  });
});

test("keeps authorialNote footnotes attached to their host paragraph without splitting it", () => {
  const withNote = xml.replace(
    "</judgmentBody>",
    `<paragraph eId="para_fn_host"><num>99.</num><content><p>The court considered the earlier rule<authorialNote marker="1" eId="f0001"><p>First footnote paragraph.</p><p>Second footnote paragraph.</p></authorialNote> before deciding the appeal.</p></content></paragraph></judgmentBody>`,
  );
  const result = parse(withNote).unwrap();
  const hostIndex = result.documentAst.blocks.findIndex(
    ({ id }) => id === "para_fn_host",
  );
  expect(hostIndex).toBeGreaterThan(-1);
  const host = result.documentAst.blocks[hostIndex];
  expect(host?.type).toBe("paragraph");
  expect(host?.plainText).toBe(
    "99. The court considered the earlier rule1 before deciding the appeal.",
  );
  const firstNote = result.documentAst.blocks[hostIndex + 1];
  const secondNote = result.documentAst.blocks[hostIndex + 2];
  expect(firstNote?.type === "paragraph" ? firstNote.note : undefined).toEqual({
    type: "footnote",
    label: "1",
    noteId: "f0001",
  });
  expect(firstNote?.id).toBe("f0001");
  expect(firstNote?.plainText).toBe("First footnote paragraph.");
  expect(
    secondNote?.type === "paragraph" ? secondNote.note : undefined,
  ).toEqual({
    type: "footnote",
    label: "1",
    noteId: "f0001",
  });
  expect(secondNote?.plainText).toBe("Second footnote paragraph.");
});

test("handles nested blockList, mixed table cells, num-prefix notes, and empty authorialNotes", () => {
  const withEdgeNotes = xml.replace(
    "</judgmentBody>",
    () =>
      `<paragraph eId="para_edge_notes"><num>100.<authorialNote marker="a" eId="f_num"><p>Note attached to number.</p></authorialNote></num><content><p>Host text<authorialNote marker="b" eId="f_list"><blockList><item><p>Item alpha.</p></item><item><p>Item beta.</p></item></blockList></authorialNote> and empty<authorialNote marker="c" eId="f_empty"><img src="x.png"/></authorialNote> end.</p></content></paragraph><table><tr><td>Cell intro<authorialNote marker="d" eId="f_cell"><p>Cell note.</p></authorialNote><p>Cell second line.</p></td></tr></table></judgmentBody>`,
  );
  const result = parse(withEdgeNotes).unwrap();
  const blocks = result.documentAst.blocks;
  const hostIndex = blocks.findIndex(({ id }) => id === "para_edge_notes");
  expect(hostIndex).toBeGreaterThan(-1);
  const host = blocks[hostIndex];
  expect(host?.type).toBe("paragraph");
  expect(host?.plainText).toBe("100.a Host textb and emptyc end.");
  // Empty note marker is an unlinked superscript (not a dangling #f_empty link).
  expect(
    host?.type === "paragraph" &&
      host.inlines.some(
        (inline) => inline.type === "link" && inline.href === "#f_empty",
      ),
  ).toBe(false);
  expect(blocks.some(({ id }) => id === "f_num")).toBe(true);
  expect(blocks.some(({ plainText }) => plainText === "Item alpha.")).toBe(
    true,
  );
  expect(blocks.some(({ plainText }) => plainText === "Item beta.")).toBe(true);
  expect(blocks.some(({ plainText }) => plainText === "Cell note.")).toBe(true);
  expect(
    blocks.some(({ plainText }) => plainText === "Cell second line."),
  ).toBe(true);
});

test("defers notes in non-block containers and flushes before structural wrapper children", () => {
  const withWrapperNotes = xml.replace(
    "</judgmentBody>",
    () =>
      `Direct host<authorialNote marker="1" eId="f_direct"><p>Direct note.</p></authorialNote> tail.<paragraph eId="para_wrap_note"><content><p>Lead<authorialNote marker="2" eId="f_wrap"><p>Wrapped note.</p></authorialNote><span>Inline <p>Nested body.</p></span></p></content></paragraph></judgmentBody>`,
  );
  const result = parse(withWrapperNotes).unwrap();
  const blocks = result.documentAst.blocks;
  expect(blocks.some(({ plainText }) => plainText === "Direct note.")).toBe(
    true,
  );
  expect(blocks.some(({ plainText }) => plainText === "Wrapped note.")).toBe(
    true,
  );
  expect(blocks.some(({ plainText }) => plainText === "Nested body.")).toBe(
    true,
  );
});

test("handles numeric markers after digits, inline wrappers containing notes, and post-block num notes", () => {
  const withMoreNotes = xml.replace(
    "</judgmentBody>",
    () =>
      `<paragraph eId="para_num_digit"><content><p>Section 5<authorialNote marker="1" eId="f_digit"><p>Digit note.</p></authorialNote> applies.</p></content></paragraph><paragraph eId="para_inline_span"><content><p>Lead<authorialNote marker="2" eId="f_span1"><p>First note.</p></authorialNote><span>Middle<authorialNote marker="3" eId="f_span2"><p>Second note.</p></authorialNote> tail.</span> end.</p></content></paragraph><table><tr><td><p>First.</p><num>2<authorialNote marker="a" eId="f_post_num"><p>Post-block num note.</p></authorialNote></num><p>Second.</p></td></tr></table></judgmentBody>`,
  );
  const result = parse(withMoreNotes).unwrap();
  const blocks = result.documentAst.blocks;
  expect(blocks.some(({ plainText }) => plainText === "Digit note.")).toBe(
    true,
  );
  expect(blocks.some(({ plainText }) => plainText === "First note.")).toBe(
    true,
  );
  expect(blocks.some(({ plainText }) => plainText === "Second note.")).toBe(
    true,
  );
  expect(
    blocks.some(({ plainText }) => plainText === "Post-block num note."),
  ).toBe(true);
});

test("handles adjacent numeric markers, mixed-cell structural wrappers, and nested authorialNotes", () => {
  const withEdgeCases = xml.replace(
    "</judgmentBody>",
    () =>
      `<paragraph eId="para_adj_num"><content><p>Section 5<authorialNote marker="1" eId="f_adj1"><p>Adjacent first.</p></authorialNote><authorialNote marker="2" eId="f_adj2"><p>Adjacent second.</p></authorialNote> applies.</p></content></paragraph><table><tr><td>Intro. <content><num>2<authorialNote marker="a" eId="f_cell_wrap"><p>Cell wrapper note.</p></authorialNote></num><p>Body.</p></content></td></tr></table><paragraph eId="para_nested_note"><content><p>Host<authorialNote marker="a" eId="f_outer"><p>Foot 5<authorialNote marker="b" eId="f_inner"><p>Nested note.</p></authorialNote> end.</p></authorialNote></p></content></paragraph></judgmentBody>`,
  );
  const result = parse(withEdgeCases).unwrap();
  const blocks = result.documentAst.blocks;
  expect(
    blocks.some(({ plainText }) => plainText === "Section 5^12 applies."),
  ).toBe(true);
  expect(blocks.some(({ plainText }) => plainText === "Adjacent first.")).toBe(
    true,
  );
  expect(blocks.some(({ plainText }) => plainText === "Adjacent second.")).toBe(
    true,
  );
  const cellBodyIdx = blocks.findIndex(
    ({ plainText }) => plainText === "2a Body.",
  );
  const cellNoteIdx = blocks.findIndex(
    ({ plainText }) => plainText === "Cell wrapper note.",
  );
  expect(cellBodyIdx).toBeGreaterThan(-1);
  expect(cellNoteIdx).toBe(cellBodyIdx + 1);
  const outerIdx = blocks.findIndex(
    ({ plainText }) => plainText === "Foot 5b end.",
  );
  const innerIdx = blocks.findIndex(
    ({ plainText }) => plainText === "Nested note.",
  );
  expect(outerIdx).toBeGreaterThan(-1);
  expect(innerIdx).toBe(outerIdx + 1);
});
