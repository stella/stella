/**
 * The smallest valid DOCX around a document body: its content types, the
 * relationship naming the main document, and the document itself, with a
 * comments part when the body has comments.
 */

import { ZipArchive } from "@stll/docx-core/zip";

const COMMENTS_CONTENT_TYPE =
  '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>';

const contentTypes = (extraOverrides: string) =>
  [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    extraOverrides,
    "</Types>",
  ].join("");

const ROOT_RELATIONSHIPS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  "</Relationships>";

const COMMENTS_RELATIONSHIPS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rIdComments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>' +
  "</Relationships>";

const WORD_NAMESPACE =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

/**
 * A DOCX whose `w:body` holds `bodyXml`. With `commentsXml`, the `w:comment`
 * elements the body's comment ranges refer to, it also has a comments part.
 */
export const minimalDocx = async (
  bodyXml: string,
  commentsXml?: string,
): Promise<Uint8Array> => {
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    contentTypes(commentsXml === undefined ? "" : COMMENTS_CONTENT_TYPE),
  );
  zip.set("_rels/.rels", ROOT_RELATIONSHIPS);
  zip.set(
    "word/document.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      `<w:document ${WORD_NAMESPACE}>` +
      `<w:body>${bodyXml}</w:body>` +
      "</w:document>",
  );
  if (commentsXml !== undefined) {
    zip.set("word/_rels/document.xml.rels", COMMENTS_RELATIONSHIPS);
    zip.set(
      "word/comments.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        `<w:comments ${WORD_NAMESPACE}>${commentsXml}</w:comments>`,
    );
  }
  return await zip.generate({ compression: "store" });
};

/** The notes part of a document with the one footnote `text`. */
export const footnote = (text: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:footnotes ${WORD_NAMESPACE}>` +
  '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
  `<w:footnote w:id="1"><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:footnote></w:footnotes>`;

export const withFootnote = async (docx: Uint8Array, notesXml: string) => {
  const zip = await ZipArchive.read(docx);
  zip.set("word/footnotes.xml", notesXml);
  return await zip.generate({ compression: "store" });
};

export const GROUPED_PICTURE = `<w:p><w:r><w:pict xmlns:v="urn:schemas-microsoft-com:vml">
<v:group><v:shape style="width:2in;height:1in"><v:textbox><w:txbxContent>
<w:p><w:r><w:t>Rent</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape><v:line from="0,0" to="1,1"/></v:group>
</w:pict></w:r></w:p>`;
