import { panic } from "better-result";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { DOCUMENT_PROPERTY_KEYS } from "@stll/api-contract";
import type { DocumentProperty } from "@stll/api-contract";
import {
  DOCX_MIME_TYPE,
  ODT_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { pdfObjects, pdfStream } from "@stll/pdf-engine/test-fixture";

import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import {
  createEncryptedPdf,
  signedPdfFixture,
} from "@/api/tests/helpers/signed-pdf";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  constrainDocumentPropertiesEditability,
  extractDocumentProperties,
  scrubDocumentProperties,
  writeDocumentProperties,
} from "./document-properties";

const propertyFixture = (catalog: string, objects: string[], trailer = "") =>
  pdfObjects(
    [
      `<< /Type /Catalog /Pages 2 0 R ${catalog} >>`,
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
      ...objects,
    ],
    trailer,
  );

const toArrayBuffer = (source: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(source.byteLength);
  new Uint8Array(buffer).set(source);
  return buffer;
};

const zipOf = async (entries: Record<string, string>): Promise<ArrayBuffer> => {
  const zip = new ZipArchive();
  for (const [path, body] of Object.entries(entries)) {
    zip.set(path, body);
  }
  return toArrayBuffer(await zip.generate({ compression: "store" }));
};

const odfZipOf = async (
  entries: Record<string, string>,
): Promise<ArrayBuffer> => {
  const zip = new ZipArchive();
  zip.set("mimetype", ODT_MIME_TYPE, { compression: "store" });
  for (const [path, body] of Object.entries(entries)) {
    zip.set(path, body);
  }
  return toArrayBuffer(await zip.generate({ compression: "store" }));
};

const availableProperties = async (
  bytes: ArrayBuffer,
  mimeType: string,
): Promise<DocumentProperty[]> => {
  const result = await extractDocumentProperties({ bytes, mimeType });
  if (result.status !== "available") {
    throw new Error(`expected available properties, got ${result.status}`);
  }
  return result.properties;
};

const valueOf = (properties: DocumentProperty[], key: string) =>
  properties.find((property) => property.key === key)?.value;

const CORE_XML = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"',
  ' xmlns:dc="http://purl.org/dc/elements/1.1/"',
  ' xmlns:dcterms="http://purl.org/dc/terms/"',
  ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  "<dc:title>Series Seed SANE</dc:title>",
  "<dc:creator>Jane Novak &amp; Co.</dc:creator>",
  "<cp:lastModifiedBy>tomas</cp:lastModifiedBy>",
  "<cp:revision>7</cp:revision>",
  "<dc:subject></dc:subject>",
  '<dcterms:created xsi:type="dcterms:W3CDTF">2024-03-01T09:15:00Z</dcterms:created>',
  '<dcterms:modified xsi:type="dcterms:W3CDTF">2024-05-06T11:00:00Z</dcterms:modified>',
  "</cp:coreProperties>",
].join("");

const APP_XML = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">',
  "<Application>Microsoft Office Word</Application>",
  "<AppVersion>16.0000</AppVersion>",
  "<Company>Nov&#225;k Legal</Company>",
  "<Manager></Manager>",
  "<TotalTime>135</TotalTime>",
  "<Pages>12</Pages>",
  "<Words>3120</Words>",
  "</Properties>",
].join("");

describe("extractDocumentProperties (OOXML)", () => {
  it("reads core and extended properties, decoding XML entities", async () => {
    const properties = await availableProperties(
      await zipOf({
        "docProps/core.xml": CORE_XML,
        "docProps/app.xml": APP_XML,
      }),
      DOCX_MIME_TYPE,
    );

    expect(valueOf(properties, "author")).toEqual({
      type: "text",
      value: "Jane Novak & Co.",
    });
    expect(valueOf(properties, "company")).toEqual({
      type: "text",
      value: "Novák Legal",
    });
    expect(valueOf(properties, "createdAt")).toEqual({
      type: "date",
      value: "2024-03-01T09:15:00.000Z",
    });
    expect(valueOf(properties, "editingMinutes")).toEqual({
      type: "minutes",
      value: 135,
    });
    expect(valueOf(properties, "words")).toEqual({
      type: "count",
      value: 3120,
    });
  });

  it("omits empty elements instead of showing blank rows", async () => {
    const properties = await availableProperties(
      await zipOf({
        "docProps/core.xml": CORE_XML,
        "docProps/app.xml": APP_XML,
      }),
      DOCX_MIME_TYPE,
    );

    expect(valueOf(properties, "subject")).toBeUndefined();
    expect(valueOf(properties, "manager")).toBeUndefined();
  });

  it("returns the properties in declared display order", async () => {
    const properties = await availableProperties(
      await zipOf({
        "docProps/core.xml": CORE_XML,
        "docProps/app.xml": APP_XML,
      }),
      DOCX_MIME_TYPE,
    );

    const order = properties.map((property) =>
      DOCUMENT_PROPERTY_KEYS.indexOf(property.key),
    );
    expect(order).toEqual([...order].toSorted((a, b) => a - b));
  });

  it("reports a document that carries no property parts as available but empty", async () => {
    const properties = await availableProperties(
      await zipOf({ "word/document.xml": "<w:document/>" }),
      DOCX_MIME_TYPE,
    );

    expect(properties).toEqual([]);
  });

  it("does not apply property-size limits to unrelated document content", async () => {
    const properties = await availableProperties(
      await zipOf({
        "docProps/core.xml": CORE_XML,
        "docProps/app.xml": APP_XML,
        "word/document.xml": "x".repeat(2 * 1024 * 1024 + 1),
      }),
      DOCX_MIME_TYPE,
    );

    expect(valueOf(properties, "author")).toEqual({
      type: "text",
      value: "Jane Novak & Co.",
    });
  });
});

describe("extractDocumentProperties (OpenDocument)", () => {
  const META_XML = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
    ' xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"',
    ' xmlns:dc="http://purl.org/dc/elements/1.1/"><office:meta>',
    "<meta:generator>LibreOffice/24.2</meta:generator>",
    "<meta:initial-creator>Jana Dvorak</meta:initial-creator>",
    "<dc:creator>Petr Sova</dc:creator>",
    "<meta:creation-date>2023-11-02T08:00:00</meta:creation-date>",
    "<meta:editing-duration>PT1H23M30S</meta:editing-duration>",
    "<meta:editing-cycles>4</meta:editing-cycles>",
    '<meta:document-statistic meta:page-count="9" meta:word-count="2400"/>',
    "</office:meta></office:document-meta>",
  ].join("");

  it("maps initial-creator to author and dc:creator to last editor", async () => {
    const properties = await availableProperties(
      await zipOf({ "meta.xml": META_XML }),
      ODT_MIME_TYPE,
    );

    expect(valueOf(properties, "author")).toEqual({
      type: "text",
      value: "Jana Dvorak",
    });
    expect(valueOf(properties, "lastModifiedBy")).toEqual({
      type: "text",
      value: "Petr Sova",
    });
  });

  it("converts an ISO-8601 editing duration to whole minutes", async () => {
    const properties = await availableProperties(
      await zipOf({ "meta.xml": META_XML }),
      ODT_MIME_TYPE,
    );

    expect(valueOf(properties, "editingMinutes")).toEqual({
      type: "minutes",
      value: 84,
    });
  });

  it("reads the document statistics off attributes", async () => {
    const properties = await availableProperties(
      await zipOf({ "meta.xml": META_XML }),
      ODT_MIME_TYPE,
    );

    expect(valueOf(properties, "pages")).toEqual({ type: "count", value: 9 });
    expect(valueOf(properties, "words")).toEqual({
      type: "count",
      value: 2400,
    });
  });
});

describe("scrubDocumentProperties", () => {
  const scrubbed = async (
    bytes: ArrayBuffer,
    mimeType: string,
  ): Promise<Uint8Array> => {
    const result = await scrubDocumentProperties({
      bytes,
      mimeType,
      scrubbedAt: new Date("2026-01-01T00:00:00Z"),
    });
    if (result.status !== "scrubbed") {
      throw new Error(`expected scrubbed bytes, got ${result.status}`);
    }
    return result.bytes;
  };

  /**
   * The only assertion that means anything for a scrub: the identifying
   * strings are gone from the bytes, not merely hidden from our own reader.
   */
  const assertNoTrace = async (bytes: Uint8Array, needles: string[]) => {
    // latin1, not utf-8: a PDF's compressed and binary sections are not valid
    // utf-8, and a lossy decode could drop the very bytes under test.
    let raw = Buffer.from(bytes).toString("latin1");
    if (bytes.at(0) === 0x50 && bytes.at(1) === 0x4b) {
      const archive = await ZipArchive.read(bytes);
      const entries = await Promise.all(
        archive.entries().map(async (entry) => await entry.text()),
      );
      raw = entries.join("\n");
    }
    for (const needle of needles) {
      expect(raw).not.toContain(needle);
    }
  };

  it("removes names, company and drafting history from an OOXML package", async () => {
    const source = await zipOf({
      "docProps/core.xml": CORE_XML,
      "docProps/app.xml": APP_XML,
    });

    const result = await scrubbed(source, DOCX_MIME_TYPE);

    await assertNoTrace(result, ["Jane Novak", "tomas", "Novák Legal"]);
    const buffer = toArrayBuffer(result);
    const after = await availableProperties(buffer, DOCX_MIME_TYPE);
    expect(valueOf(after, "author")).toBeUndefined();
    expect(valueOf(after, "company")).toBeUndefined();
    expect(valueOf(after, "lastModifiedBy")).toBeUndefined();
    expect(valueOf(after, "createdAt")).toBeUndefined();
    expect(valueOf(after, "editingMinutes")).toBeUndefined();
  });

  it("keeps the counts and the producing application, which identify nobody", async () => {
    const source = await zipOf({
      "docProps/core.xml": CORE_XML,
      "docProps/app.xml": APP_XML,
    });

    const after = await availableProperties(
      toArrayBuffer(await scrubbed(source, DOCX_MIME_TYPE)),
      DOCX_MIME_TYPE,
    );

    expect(valueOf(after, "words")).toEqual({ type: "count", value: 3120 });
    expect(valueOf(after, "application")).toEqual({
      type: "text",
      value: "Microsoft Office Word",
    });
  });

  it("preserves only stella provenance properties in custom.xml", async () => {
    const custom =
      '<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties">' +
      '<property name="stella-ref"><vt:lpwstr>2026/001/015.v3</vt:lpwstr></property>' +
      '<property name="client"><vt:lpwstr>Secret Client</vt:lpwstr></property></Properties>';
    const source = await zipOf({
      "docProps/core.xml": CORE_XML,
      "docProps/app.xml": APP_XML,
      "docProps/custom.xml": custom,
    });

    const result = await scrubbed(source, DOCX_MIME_TYPE);

    await assertNoTrace(result, ["Jane Novak"]);
    const archive = await ZipArchive.read(result);
    const preserved = await archive.entry("docProps/custom.xml")?.text();
    expect(preserved).toContain("2026/001/015.v3");
    expect(preserved).not.toContain("Secret Client");
  });

  it("scrubs property elements through their namespace URI, regardless of prefix", async () => {
    const core = CORE_XML.replaceAll("dc:", "d:").replace(
      'xmlns:dc="http://purl.org/dc/elements/1.1/"',
      'xmlns:d="http://purl.org/dc/elements/1.1/"',
    );
    const app = APP_XML.replaceAll("<Company>", "<ep:Company>")
      .replaceAll("</Company>", "</ep:Company>")
      .replace(
        '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">',
        '<ep:Properties xmlns:ep="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">',
      )
      .replace("</Properties>", "</ep:Properties>");

    const result = await scrubbed(
      await zipOf({
        "docProps/core.xml": core,
        "docProps/app.xml": app,
      }),
      DOCX_MIME_TYPE,
    );

    await assertNoTrace(result, ["Jane Novak", "Nov&#225;k Legal"]);
  });

  it("keeps typed OOXML collaboration metadata schema-valid and anonymous", async () => {
    const comments =
      '<x:comments xmlns:x="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<x:comment x:author="Jane Novak" x:initials="JN" x:date="2024-01-01T00:00:00Z"/></x:comments>';
    const document =
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>' +
      '<w:ins w:id="1" w:author="Jane Novak" w:date="2024-01-01T00:00:00Z"><w:r><w:t>added</w:t></w:r></w:ins>' +
      '<w:del w:id="2" w:author="Jane Novak" w:date="2024-01-01T00:00:00Z"><w:r><w:delText>deleted</w:delText></w:r></w:del>' +
      "</w:p></w:body></w:document>";
    const result = await scrubbed(
      await zipOf({
        "docProps/core.xml": CORE_XML,
        "docProps/app.xml": APP_XML,
        "word/comments.xml": comments,
        "word/document.xml": document,
      }),
      DOCX_MIME_TYPE,
    );

    await assertNoTrace(result, ["Jane Novak", "JN", "2024-01-01T00:00:00Z"]);
    const archive = await ZipArchive.read(result);
    const core = await archive.entry("docProps/core.xml")?.text();
    const scrubbedComments = await archive.entry("word/comments.xml")?.text();
    const scrubbedDocument = await archive.entry("word/document.xml")?.text();

    expect(core).not.toMatch(
      /<(?:cp:revision|cp:lastPrinted|dcterms:(?:created|modified))\b/u,
    );
    expect(scrubbedComments).toContain('x:author="Author"');
    expect(scrubbedComments).toContain('x:initials="A"');
    expect(scrubbedComments).not.toMatch(/x:date=/u);
    expect(scrubbedDocument?.match(/w:author="Author"/gu)).toHaveLength(2);
    expect(scrubbedDocument).not.toMatch(/w:date=/u);
  });

  it.each([
    "<broken>",
    '<!DOCTYPE root [<!ENTITY identity "Generated Person">]><root/>',
  ])("refuses unreadable collaboration XML", async (xml) => {
    const result = await scrubDocumentProperties({
      bytes: await zipOf({
        "docProps/core.xml": CORE_XML,
        "docProps/app.xml": APP_XML,
        "word/comments.xml": xml,
      }),
      mimeType: DOCX_MIME_TYPE,
    });
    expect(result.status).toBe("unreadable");
  });

  it("scrubs collaboration identities across office XML parts and keeps body text and references", async () => {
    const parts = {
      "word/people.xml":
        '<w15:people xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"><w15:person w15:author="Generated Person"><w15:presenceInfo w15:userId="generated@example.test" w15:providerId="Generated Provider"/></w15:person></w15:people>',
      "xl/comments1.xml":
        '<comments><authors><author>Generated Person</author></authors><comment authorId="0"><text>Comment body</text></comment></comments>',
      "xl/persons/person.xml":
        '<personList><person id="reference-id" displayName="Generated Person" userId="generated@example.test" providerId="Generated Provider"/></personList>',
      "ppt/commentAuthors.xml":
        '<authors><cmAuthor id="0" name="Generated Person" initials="GP"/></authors>',
      "ppt/authors.xml":
        '<authors><author id="reference-id" name="Generated Person" userId="generated@example.test" providerId="Generated Provider"/></authors>',
    };
    const output = await scrubbed(
      await zipOf({
        "docProps/core.xml": CORE_XML,
        "docProps/app.xml": APP_XML,
        ...parts,
      }),
      DOCX_MIME_TYPE,
    );
    await assertNoTrace(output, [
      "Generated Person",
      "generated@example.test",
      "Generated Provider",
      'initials="GP"',
    ]);
    const archive = await ZipArchive.read(output);
    expect(await archive.entry("xl/comments1.xml")?.text()).toContain(
      "Comment body",
    );
    expect(await archive.entry("xl/persons/person.xml")?.text()).toContain(
      'id="reference-id"',
    );
    expect(await archive.entry("ppt/authors.xml")?.text()).toContain(
      'id="reference-id"',
    );
  });

  it("scrubs ODF annotation creators without changing annotation body text", async () => {
    const output = await scrubbed(
      await odfZipOf({
        "meta.xml":
          '<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"/>',
        "content.xml":
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><office:annotation><dc:creator>Generated Person</dc:creator><body>Comment body</body></office:annotation></office:document-content>',
      }),
      ODT_MIME_TYPE,
    );
    await assertNoTrace(output, ["Generated Person"]);
    const archive = await ZipArchive.read(output);
    expect(await archive.entry("content.xml")?.text()).toContain(
      "Comment body",
    );
  });

  it("clears the OpenDocument meta part, statistics included", async () => {
    const meta = [
      '<?xml version="1.0"?>',
      '<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
      ' xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"',
      ' xmlns:dc="http://purl.org/dc/elements/1.1/"><office:meta>',
      "<meta:initial-creator>Jana Dvorak</meta:initial-creator>",
      "<dc:creator>Petr Sova</dc:creator>",
      "<meta:editing-duration>PT1H23M30S</meta:editing-duration>",
      '<meta:document-statistic meta:page-count="9"/>',
      "</office:meta></office:document-meta>",
    ].join("");

    const result = await scrubbed(
      await odfZipOf({ "meta.xml": meta }),
      ODT_MIME_TYPE,
    );

    await assertNoTrace(result, ["Jana Dvorak", "Petr Sova", "PT1H23M30S"]);
    expect(
      await availableProperties(toArrayBuffer(result), ODT_MIME_TYPE),
    ).toEqual([]);
  });

  it("removes ODF user-defined metadata and preserves the stored first mimetype entry", async () => {
    const meta =
      '<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
      'xmlns:m="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"><office:meta>' +
      '<m:user-defined m:name="matter">Secret Matter</m:user-defined>' +
      "</office:meta></office:document-meta>";
    const result = await scrubbed(
      await odfZipOf({ "meta.xml": meta }),
      ODT_MIME_TYPE,
    );

    await assertNoTrace(result, ["Secret Matter"]);
    const view = new DataView(
      result.buffer,
      result.byteOffset,
      result.byteLength,
    );
    expect(view.getUint32(0, true)).toBe(0x04_03_4b_50);
    expect(view.getUint16(8, true)).toBe(0);
    const nameLength = view.getUint16(26, true);
    const firstName = new TextDecoder().decode(
      result.slice(30, 30 + nameLength),
    );
    expect(firstName).toBe("mimetype");
  });

  it("refuses signed ZIP-based documents", async () => {
    const signedCases = [
      [
        DOCX_MIME_TYPE,
        "_xmlsignatures/sig1.xml",
        { "docProps/core.xml": CORE_XML, "docProps/app.xml": APP_XML },
      ],
      [
        ODT_MIME_TYPE,
        "META-INF/documentsignatures.xml",
        { "meta.xml": "<meta/>" },
      ],
    ] as const;
    const results = await Promise.all(
      signedCases.map(async ([mimeType, signaturePath, entries]) => {
        const source =
          mimeType === ODT_MIME_TYPE
            ? await odfZipOf({ ...entries, [signaturePath]: "<signature/>" })
            : await zipOf({ ...entries, [signaturePath]: "<signature/>" });
        return await scrubDocumentProperties({ bytes: source, mimeType });
      }),
    );
    expect(results.map(({ status }) => status)).toEqual(["signed", "signed"]);
  });

  it("reports missing or malformed required OOXML property parts as unreadable", async () => {
    const missing = await scrubDocumentProperties({
      bytes: await zipOf({ "docProps/core.xml": CORE_XML }),
      mimeType: DOCX_MIME_TYPE,
    });
    const malformed = await scrubDocumentProperties({
      bytes: await zipOf({
        "docProps/core.xml": "<wrong/>",
        "docProps/app.xml": APP_XML,
      }),
      mimeType: DOCX_MIME_TYPE,
    });

    expect(missing.status).toBe("unreadable");
    expect(malformed.status).toBe("unreadable");
  });

  it.each(["alpha beta", "alpha, beta", "alpha,beta"])(
    "reads PDF Info, document language and displayed page count with keywords %s",
    async (keywords) => {
      const doc = propertyFixture(
        "/Lang (cs-CZ)",
        [
          `<< /Title <FEFF0050015900ED006C006F00680061> /Keywords (${keywords}) /CreationDate (D:20240301091500Z) >>`,
        ],
        "/Info 4 0 R",
      );
      const properties = await availableProperties(
        toArrayBuffer(doc),
        PDF_MIME_TYPE,
      );
      expect(valueOf(properties, "title")?.value).toBe("Příloha");
      expect(valueOf(properties, "keywords")?.value).toBe("alpha, beta");
      expect(valueOf(properties, "language")?.value).toBe("cs-CZ");
      expect(valueOf(properties, "createdAt")?.value).toBe(
        "2024-03-01T09:15:00.000Z",
      );
      expect(valueOf(properties, "pages")?.value).toBe(1);
    },
  );

  it("removes PDF Info and the XMP packet that duplicates it", async () => {
    const source = toArrayBuffer(
      propertyFixture(
        "/Metadata 5 0 R",
        [
          "<< /Title (Project Falcon draft 3) /Author (Jana Novakova) /Subject (Internal only) /Keywords (confidential) /Producer (Acme PDF 9) /CreationDate (D:20240301091500Z) >>",
          pdfStream(
            '<x:xmpmeta xmlns:x="adobe:ns:meta/"><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Project Falcon draft 3</dc:title></x:xmpmeta>',
            "/Type /Metadata /Subtype /XML",
          ),
        ],
        "/Info 4 0 R",
      ),
    );
    const result = await scrubbed(source, PDF_MIME_TYPE);

    await assertNoTrace(result, [
      "Project Falcon",
      "Jana Novakova",
      "Internal only",
      "confidential",
      "Acme PDF 9",
    ]);
    const reloaded = await availableProperties(
      toArrayBuffer(result),
      PDF_MIME_TYPE,
    );
    expect(Buffer.from(result).toString("latin1")).not.toContain("/Metadata");
    expect(valueOf(reloaded, "title")?.value).toBeFalsy();
    expect(valueOf(reloaded, "author")?.value).toBeFalsy();
    expect(valueOf(reloaded, "createdAt")?.value).toBe(
      "2026-01-01T00:00:00.000Z",
    );
  });

  it.each([undefined, "fixture-user"])(
    "preserves password protection when scrubbing a PDF",
    async (password) => {
      const source = await createEncryptedPdf(password);
      expect(
        await scrubDocumentProperties({
          bytes: toArrayBuffer(source),
          mimeType: PDF_MIME_TYPE,
        }),
      ).toEqual({ status: "password-protected" });
    },
  );

  it("refuses a signed PDF rather than silently breaking the signature", async () => {
    const source = toArrayBuffer(
      propertyFixture("/AcroForm << /SigFlags 1 /Fields [4 0 R] >>", [
        "<< /FT /Sig /T (Signature1) >>",
      ]),
    );
    const result = await scrubDocumentProperties({
      bytes: source,
      mimeType: PDF_MIME_TYPE,
    });

    expect(result.status).toBe("signed");
  });

  it("refuses a signed PDF whose current form no longer shows the signature", async () => {
    const signed = await signedPdfFixture("inherit-signature-value");
    const revision = Buffer.from(signed)
      .toString("latin1")
      .split("%%EOF")
      .at(-2);
    expect(revision).toContain("/Parent");
    expect(revision).not.toContain("/SigFlags");

    const result = await scrubDocumentProperties({
      bytes: toArrayBuffer(signed),
      mimeType: PDF_MIME_TYPE,
    });

    expect(result.status).toBe("signed");
  });

  it("refuses a format it cannot clean instead of returning it untouched", async () => {
    const result = await scrubDocumentProperties({
      bytes: new ArrayBuffer(8),
      mimeType: "application/msword",
    });

    expect(result).toEqual({ status: "unsupported-format" });
  });
});

describe("extractDocumentProperties (failure modes)", () => {
  it("reports a format it cannot read rather than an empty list", async () => {
    const result = await extractDocumentProperties({
      bytes: new ArrayBuffer(8),
      mimeType: "application/msword",
    });

    expect(result).toEqual({ status: "unsupported-format" });
  });

  it("reports bytes that are not the archive their MIME type claims", async () => {
    const result = await extractDocumentProperties({
      bytes: toArrayBuffer(new TextEncoder().encode("not a zip at all")),
      mimeType: DOCX_MIME_TYPE,
    });

    expect(result).toEqual({ status: "unreadable" });
  });
});

describe("document property editability", () => {
  it("cannot grant editability when the caller lacks update permission", () => {
    expect(
      constrainDocumentPropertiesEditability(
        { status: "available", properties: [], editable: true },
        false,
      ),
    ).toEqual({ status: "available", properties: [], editable: false });
    expect(
      constrainDocumentPropertiesEditability(
        { status: "available", properties: [], editable: false },
        true,
      ),
    ).toEqual({ status: "available", properties: [], editable: false });
  });
});

describe("writeDocumentProperties", () => {
  const source = async () =>
    await zipOf({
      "docProps/core.xml": CORE_XML,
      "docProps/app.xml": APP_XML,
      "word/document.xml": "<w:document/>",
    });

  const writtenBytes = async (
    values: Parameters<typeof writeDocumentProperties>[0]["values"],
  ): Promise<ArrayBuffer> => {
    const result = await writeDocumentProperties({
      bytes: await source(),
      mimeType: DOCX_MIME_TYPE,
      values,
    });
    if (result.status !== "written") {
      throw new Error(`expected written bytes, got ${result.status}`);
    }
    return toArrayBuffer(result.bytes);
  };

  it("writes each property into the part it belongs to", async () => {
    const written = await writtenBytes({
      author: "Petra Harbrook",
      company: "Harbrook & Partners",
    });

    const properties = await availableProperties(written, DOCX_MIME_TYPE);
    expect(valueOf(properties, "author")).toEqual({
      type: "text",
      value: "Petra Harbrook",
    });
    // core.xml and app.xml have different roots and namespaces, so a value
    // written into the wrong part reads back missing.
    expect(valueOf(properties, "company")).toEqual({
      type: "text",
      value: "Harbrook & Partners",
    });
  });

  it("escapes markup so a value cannot forge a sibling property", async () => {
    const injection = "</dc:title><dc:creator>forged</dc:creator><dc:title>";
    const written = await writtenBytes({ title: injection });

    const properties = await availableProperties(written, DOCX_MIME_TYPE);
    expect(valueOf(properties, "title")).toEqual({
      type: "text",
      value: injection,
    });
    // The forged element must not have displaced the real author.
    expect(valueOf(properties, "author")).toEqual({
      type: "text",
      value: "Jane Novak & Co.",
    });
  });

  it("writes replacement patterns literally", async () => {
    // JS interprets $&, $$, $` and $' in a replacement string even when the
    // search is a plain string, so a value containing them would otherwise
    // splice the surrounding markup into the property.
    const value = "Dollar $& and $$ and $` and $' and $1";
    const written = await writtenBytes({ company: value });

    expect(
      valueOf(await availableProperties(written, DOCX_MIME_TYPE), "company"),
    ).toEqual({ type: "text", value });
  });

  it("fills an element the document left empty", async () => {
    const written = await writtenBytes({ manager: "Tomas" });

    expect(
      valueOf(await availableProperties(written, DOCX_MIME_TYPE), "manager"),
    ).toEqual({ type: "text", value: "Tomas" });
  });

  it("adds a property the document never carried", async () => {
    // CORE_XML has no cp:category at all, so this can only be satisfied by
    // appending a new element before the closing root.
    const written = await writtenBytes({ category: "Financing" });

    expect(
      valueOf(await availableProperties(written, DOCX_MIME_TYPE), "category"),
    ).toEqual({ type: "text", value: "Financing" });
  });

  it("leaves properties it was not asked to change alone", async () => {
    const written = await writtenBytes({ author: "Someone Else" });

    const properties = await availableProperties(written, DOCX_MIME_TYPE);
    expect(valueOf(properties, "title")).toEqual({
      type: "text",
      value: "Series Seed SANE",
    });
    expect(valueOf(properties, "lastModifiedBy")).toEqual({
      type: "text",
      value: "tomas",
    });
  });

  it("creates the properties parts a document never carried", async () => {
    // Plenty of generators emit no docProps at all. Skipping the write there
    // reported success and changed nothing, so every edit to such a file was
    // silently discarded.
    const bare = await zipOf({
      "[Content_Types].xml":
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        "</Types>",
      "_rels/.rels":
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        "</Relationships>",
      "word/document.xml": "<w:document/>",
    });

    const result = await writeDocumentProperties({
      bytes: bare,
      mimeType: DOCX_MIME_TYPE,
      values: { author: "Petra Harbrook", company: "Harbrook & Partners" },
    });
    if (result.status !== "written") {
      throw new Error(`expected written bytes, got ${result.status}`);
    }
    const written = toArrayBuffer(result.bytes);

    const properties = await availableProperties(written, DOCX_MIME_TYPE);
    expect(valueOf(properties, "author")).toEqual({
      type: "text",
      value: "Petra Harbrook",
    });
    expect(valueOf(properties, "company")).toEqual({
      type: "text",
      value: "Harbrook & Partners",
    });

    // A part no reader can find is the same as no part at all, so both
    // manifests must declare it and the relationship id must not collide.
    const archive = await ZipArchive.read(written);
    const contentTypes = await archive.entry("[Content_Types].xml")?.text();
    const rels = await archive.entry("_rels/.rels")?.text();
    expect(contentTypes).toContain("/docProps/core.xml");
    expect(contentTypes).toContain("/docProps/app.xml");
    expect(rels).toContain("docProps/core.xml");
    expect(rels).toContain("docProps/app.xml");
    expect(rels).toContain('Id="rId2"');
    expect(rels).toContain('Id="rId3"');
  });

  it("refuses a format it cannot write rather than returning the input unchanged", async () => {
    const result = await writeDocumentProperties({
      bytes: await zipOf({
        "meta.xml":
          '<office:document-meta xmlns:office="urn:office"></office:document-meta>',
      }),
      mimeType: ODT_MIME_TYPE,
      values: { author: "Petra" },
    });

    expect(result).toEqual({ status: "unsupported-format" });
  });

  it("reports bytes that are not the archive their MIME type claims", async () => {
    const result = await writeDocumentProperties({
      bytes: toArrayBuffer(new TextEncoder().encode("not a zip at all")),
      mimeType: DOCX_MIME_TYPE,
      values: { author: "Petra" },
    });

    expect(result).toEqual({ status: "unreadable" });
  });

  it("rejects XML 1.0-forbidden control characters", async () => {
    const result = await writeDocumentProperties({
      bytes: await source(),
      mimeType: DOCX_MIME_TYPE,
      values: { author: "Petra\u0000Harbrook" },
    });

    expect(result).toEqual({ status: "unreadable" });
  });

  it("rejects a property part whose required root is missing", async () => {
    const result = await writeDocumentProperties({
      bytes: await zipOf({
        "docProps/core.xml": "<wrong/>",
        "docProps/app.xml": APP_XML,
      }),
      mimeType: DOCX_MIME_TYPE,
      values: { author: "Petra" },
    });

    expect(result).toEqual({ status: "unreadable" });
  });

  it("refuses an incomplete property element", async () => {
    const coreXml =
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>unfinished</cp:coreProperties>';
    const result = await writeDocumentProperties({
      bytes: await zipOf({
        "docProps/core.xml": coreXml,
        "docProps/app.xml": APP_XML,
        "word/document.xml": "<w:document/>",
      }),
      mimeType: DOCX_MIME_TYPE,
      values: { title: "Updated" },
    });

    expect(result).toEqual({ status: "unreadable" });
  });
});

describe("document property failure reporting", () => {
  let analytics: RecordingAnalytics;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
  });

  afterEach(() => {
    analytics.restore();
  });

  const exceptionClasses = () =>
    analytics.exceptions().map((event) => event.properties["error.class"]);

  // Bytes whose first access panics, standing in for a fault inside the reader
  // rather than a malformed file.
  const panickingBytes = () =>
    asTestRaw<ArrayBuffer>({
      get [Symbol.iterator]() {
        return panic("document bytes unavailable");
      },
    });

  const notAnArchive = () =>
    toArrayBuffer(new TextEncoder().encode("not a zip at all"));
  const notAPdf = () => toArrayBuffer(new TextEncoder().encode("not a pdf"));

  it("answers a malformed file as unreadable without reporting it", async () => {
    const results = [
      await extractDocumentProperties({
        bytes: notAnArchive(),
        mimeType: DOCX_MIME_TYPE,
      }),
      await extractDocumentProperties({
        bytes: notAPdf(),
        mimeType: PDF_MIME_TYPE,
      }),
      await scrubDocumentProperties({
        bytes: notAnArchive(),
        mimeType: ODT_MIME_TYPE,
      }),
      await scrubDocumentProperties({
        bytes: notAPdf(),
        mimeType: PDF_MIME_TYPE,
      }),
      await scrubDocumentProperties({
        bytes: await zipOf({
          "docProps/core.xml": "<wrong/>",
          "docProps/app.xml": APP_XML,
        }),
        mimeType: DOCX_MIME_TYPE,
      }),
      await writeDocumentProperties({
        bytes: notAnArchive(),
        mimeType: DOCX_MIME_TYPE,
        values: { author: "Petra" },
      }),
    ];

    expect(results.map(({ status }) => status)).toEqual(
      results.map(() => "unreadable"),
    );
    expect(exceptionClasses()).toEqual([]);
  });

  it("reports a panic raised while reading and still answers unreadable", async () => {
    const result = await extractDocumentProperties({
      bytes: panickingBytes(),
      mimeType: PDF_MIME_TYPE,
    });

    expect(result).toEqual({ status: "unreadable" });
    expect(exceptionClasses()).toEqual(["Panic"]);
  });

  it("reports a panic raised while scrubbing and still answers unreadable", async () => {
    const result = await scrubDocumentProperties({
      bytes: panickingBytes(),
      mimeType: PDF_MIME_TYPE,
    });

    expect(result).toEqual({ status: "unreadable" });
    expect(exceptionClasses()).toEqual(["Panic"]);
  });

  it("reports an internal failure while writing and still answers unreadable", async () => {
    const result = await writeDocumentProperties({
      bytes: await zipOf({
        "docProps/core.xml": CORE_XML,
        "docProps/app.xml": APP_XML,
      }),
      mimeType: DOCX_MIME_TYPE,
      // Not a string, so escaping the value fails inside the writer.
      values: { author: asTestRaw<string>(42) },
    });

    expect(result).toEqual({ status: "unreadable" });
    expect(exceptionClasses()).toEqual(["TypeError"]);
  });
});
