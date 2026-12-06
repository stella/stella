import { ZipArchive } from "@stll/docx-core/zip";

// Invented documents, built part by part.
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const W =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const OFFICE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const WORD = "application/vnd.openxmlformats-officedocument.wordprocessingml";

const docx = async ({
  body,
  styles,
  numbering,
}: {
  body: string;
  styles: string;
  numbering: string;
}): Promise<Uint8Array> => {
  const zip = new ZipArchive();
  const parts = {
    "[Content_Types].xml": `${XML}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${WORD}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${WORD}.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="${WORD}.numbering+xml"/></Types>`,
    "_rels/.rels": `${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/_rels/document.xml.rels": `${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${OFFICE}/numbering" Target="numbering.xml"/></Relationships>`,
    "word/document.xml": `${XML}<w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`,
    "word/styles.xml": `${XML}<w:styles ${W}>${styles}</w:styles>`,
    "word/numbering.xml": `${XML}<w:numbering ${W}>${numbering}</w:numbering>`,
  };
  for (const [path, content] of Object.entries(parts)) {
    zip.set(path, content);
  }
  return await zip.generate();
};

const run = (text: string) =>
  `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const paragraph = (text: string, properties = ""): string =>
  `<w:p>${properties === "" ? "" : `<w:pPr>${properties}</w:pPr>`}${run(text)}</w:p>`;
const styled = (styleId: string): string => `<w:pStyle w:val="${styleId}"/>`;
const listed = (numId: number, ilvl: number): string =>
  `<w:numPr><w:ilvl w:val="${String(ilvl)}"/><w:numId w:val="${String(numId)}"/></w:numPr>`;
const style = (styleId: string, name: string, properties = ""): string =>
  `<w:style w:type="paragraph" w:styleId="${styleId}"><w:name w:val="${name}"/>${properties === "" ? "" : `<w:pPr>${properties}</w:pPr>`}</w:style>`;
const level = (
  ilvl: number,
  numFmt: string,
  lvlText: string,
  pStyle = "",
): string =>
  `<w:lvl w:ilvl="${String(ilvl)}"><w:start w:val="1"/><w:numFmt w:val="${numFmt}"/>${pStyle === "" ? "" : `<w:pStyle w:val="${pStyle}"/>`}<w:lvlText w:val="${lvlText}"/></w:lvl>`;
const list = (id: number, levels: string): string =>
  `<w:abstractNum w:abstractNumId="${String(id)}"><w:multiLevelType w:val="multilevel"/>${levels}</w:abstractNum>`;
const instance = (numId: number, abstractNumId: number): string =>
  `<w:num w:numId="${String(numId)}"><w:abstractNumId w:val="${String(abstractNumId)}"/></w:num>`;
const NORMAL =
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>';

export const reformatTemplateFixture = async () =>
  await docx({
    body: [
      paragraph("AGREEMENT", styled("Title")),
      paragraph("Heading", styled("Article")),
      paragraph("Clause text.", styled("Clause1")),
    ].join(""),
    styles: [
      NORMAL,
      style("Title", "Title"),
      style("Body", "Body Text"),
      style("Article", "Article heading", listed(1, 0)),
      style("Clause1", "Clause 1.1", listed(1, 1)),
    ].join(""),
    numbering:
      list(
        0,
        level(0, "decimal", "Article %1", "Article") +
          level(1, "decimal", "%1.%2.", "Clause1") +
          level(2, "lowerLetter", "(%3)"),
      ) + instance(1, 0),
  });

/** A short agreement; `tracked` adds an insertion nobody accepted yet. */
export const reformatSourceFixture = async ({
  tracked = false,
}: { tracked?: boolean } = {}) =>
  await docx({
    body: [
      paragraph("SERVICES AGREEMENT"),
      paragraph("Article 1"),
      paragraph("Scope"),
      paragraph("The supplier provides the services.", listed(1, 0)),
      tracked
        ? `<w:p><w:pPr>${listed(1, 0)}</w:pPr>${run("The customer pays ")}<w:ins w:id="1" w:author="Reviewer" w:date="2026-01-01T00:00:00Z">${run("the agreed ")}</w:ins>${run("fee.")}</w:p>`
        : paragraph("The customer pays the fee.", listed(1, 0)),
      paragraph("A closing sentence."),
    ].join(""),
    styles: NORMAL,
    numbering: list(0, level(0, "decimal", "1.%1.")) + instance(1, 0),
  });
