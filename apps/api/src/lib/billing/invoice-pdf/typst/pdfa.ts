import { panic } from "better-result";

import { openPdfEditor } from "@/api/lib/files/darkline-page-editor";

import srgbProfilePath from "./icc/sRGB-v2-micro.icc" with { type: "file" };

/** How an embedded file relates to the visible document (ISO 32000-2 / PDF/A-3). */
type AttachmentRelationship = "Source" | "Data" | "Alternative" | "Supplement";

export type PdfA3Attachment = {
  name: string;
  bytes: Uint8Array;
  mimeType: string;
  description: string;
  relationship: AttachmentRelationship;
};

type PdfA3Options = {
  title: string;
  lang: string;
  /** Fixed so the same snapshot always produces the same metadata. */
  createdAt: Date;
  attachments: PdfA3Attachment[];
};

export const PDFA_PRODUCER = "stella";
const PDFA_CREATOR_TOOL = "stella invoice renderer (Typst)";

const escapeXml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

// XMP dates must equal the Info dictionary dates; both are written in UTC.
const xmpDate = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/u, "Z");

const xmpPacket = ({ title, lang, createdAt }: PdfA3Options) => {
  const when = xmpDate(createdAt);
  return `<?xpacket begin="\u{FEFF}" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
   <pdfaid:part>3</pdfaid:part>
   <pdfaid:conformance>B</pdfaid:conformance>
   <dc:format>application/pdf</dc:format>
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(title)}</rdf:li></rdf:Alt></dc:title>
   <dc:language><rdf:Bag><rdf:li>${escapeXml(lang)}</rdf:li></rdf:Bag></dc:language>
   <xmp:CreatorTool>${PDFA_CREATOR_TOOL}</xmp:CreatorTool>
   <xmp:CreateDate>${when}</xmp:CreateDate>
   <xmp:ModifyDate>${when}</xmp:ModifyDate>
   <xmp:MetadataDate>${when}</xmp:MetadataDate>
   <pdf:Producer>${PDFA_PRODUCER}</pdf:Producer>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
};

/**
 * Turns a Typst PDF into a PDF/A-3b candidate: XMP identification and
 * metadata matching the Info dictionary, an sRGB output intent, and embedded
 * files declared as associated files. Typst already embeds every font and
 * writes a file identifier.
 */
export const toPdfA3 = async (source: Uint8Array, options: PdfA3Options) => {
  const writable = await openPdfEditor(source);
  if (writable.isErr()) {
    return panic("Cannot edit the freshly rendered invoice", writable.error);
  }
  using editor = writable.value;
  const date = xmpDate(options.createdAt);
  for (const attachment of options.attachments) {
    editor.attach(
      attachment.name,
      attachment.bytes,
      attachment.mimeType,
      attachment.description,
      attachment.relationship,
      date,
    );
  }
  return editor.invoice(
    options.title,
    options.lang,
    PDFA_CREATOR_TOOL,
    PDFA_PRODUCER,
    date,
    new TextEncoder().encode(xmpPacket(options)),
    await Bun.file(srgbProfilePath).bytes(),
  );
};
