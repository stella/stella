import { ZipArchive } from "@stll/docx-core/zip";
import { OOXML_NS } from "@stll/docx-utils";

const MARK = 'w:author="Reviewer" w:date="2026-01-05T09:00:00Z"';
const NAMESPACES = `xmlns:w="${OOXML_NS.w}" xmlns:r="${OOXML_NS.r}"`;

const run = (text: string) =>
  `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;

/** An inserted custom XML range: Word records it, and it stays as it is. */
export const customXmlChange = (id: number, text: string) =>
  `<w:customXmlInsRangeStart w:id="${String(id)}" ${MARK}/>${run(text)}` +
  `<w:customXmlInsRangeEnd w:id="${String(id)}"/>`;

const partOverride = (name: string) =>
  `<Override PartName="/word/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${name.replace(/\d+$/u, "")}+xml"/>`;

const relationship = (type: string, name: string) =>
  `<Relationship Id="${name}" Type="${OOXML_NS.r}/${type}" Target="${name}.xml"/>`;

type KeptChangesDocxOptions = {
  /** The clause after "Payment is due in "; one version differs from another. */
  term: string;
  /** Whether the file carries the three changes nobody can accept or reject. */
  keptChanges: boolean;
  insertedFootnote?: boolean;
};

/**
 * An invented agreement with one ordinary insertion in the body and, on
 * request, one change of a kind that stays in the body, the header and the
 * footnote each.
 */
export const docxWithKeptChanges = async ({
  keptChanges,
  insertedFootnote = false,
  term,
}: KeptChangesDocxOptions): Promise<ArrayBuffer> => {
  const kept = (id: number, text: string) =>
    keptChanges ? customXmlChange(id, text) : run(text);
  const noteInsertion = (id: number, xml: string) =>
    insertedFootnote
      ? `<w:ins w:id="${String(id)}" ${MARK}>${xml}</w:ins>`
      : xml;
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    `<Types xmlns="${OOXML_NS.ct}">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      `${partOverride("header1")}${partOverride("footnotes")}</Types>`,
  );
  zip.set(
    "_rels/.rels",
    `<Relationships xmlns="${OOXML_NS.pr}"><Relationship Id="main" Type="${OOXML_NS.r}/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  zip.set(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="${OOXML_NS.pr}">${relationship("header", "header1")}${relationship("footnotes", "footnotes")}</Relationships>`,
  );
  zip.set(
    "word/document.xml",
    `<w:document ${NAMESPACES}><w:body>` +
      `<w:p>${run(`Payment is due in ${term}`)}<w:ins w:id="1" ${MARK}>${run(" by transfer")}</w:ins></w:p>` +
      `<w:p>${kept(2, "The buyer pays the price.")}${noteInsertion(21, '<w:r><w:footnoteReference w:id="1"/></w:r>')}</w:p>` +
      '<w:sectPr><w:headerReference w:type="default" r:id="header1"/></w:sectPr>' +
      "</w:body></w:document>",
  );
  zip.set(
    "word/header1.xml",
    `<w:hdr ${NAMESPACES}><w:p>${kept(3, "Purchase agreement")}</w:p></w:hdr>`,
  );
  zip.set(
    "word/footnotes.xml",
    `<w:footnotes ${NAMESPACES}><w:footnote w:id="1"><w:p>${noteInsertion(25, kept(4, "Plus tax."))}</w:p></w:footnote></w:footnotes>`,
  );
  return new Uint8Array(await zip.generate({ compression: "store" })).buffer;
};
