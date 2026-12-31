import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import { SaxesParser } from "saxes";
import * as slimdom from "slimdom";

import { VERIFICATION_CODE_ALPHABET } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { DESKTOP_EDIT_FILE_TYPE_CONFIG } from "@/api/lib/desktop-edit-file-types";
import {
  extractStamp,
  injectStamp,
  isStampableDocx,
  stripStamp,
} from "@/api/lib/docx-stamp";
import { scrubDocumentProperties } from "@/api/lib/files/document-properties";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";

// ── Helpers ─────────────────────────────────────────────

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R_NS =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const DOCX_CONFIG = DESKTOP_EDIT_FILE_TYPE_CONFIG.docx;

const CONTENT_TYPES_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
  '  <Default Extension="xml" ContentType="application/xml"/>',
  '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
  `  <Override PartName="/${DOCX_CONFIG.mainPartPath}" ContentType="${DOCX_CONFIG.mainPartContentType}"/>`,
  "</Types>",
].join("\n");

const makeDocx = async (opts?: {
  appXml?: string;
  coreXml?: string;
  documentXml?: string;
  additionalFiles?: Readonly<Record<string, string>>;
  footerXml?: string;
  footerRels?: string;
  customXml?: string;
  contentTypes?: string;
  docRels?: string;
}): Promise<ArrayBuffer> => {
  const zip = new ZipArchive();

  zip.set(
    "word/document.xml",
    opts?.documentXml ??
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
        "<w:body>",
        "<w:p><w:r><w:t>Hello</w:t></w:r></w:p>",
        "<w:sectPr></w:sectPr>",
        "</w:body>",
        "</w:document>",
      ].join("\n"),
  );

  zip.set("[Content_Types].xml", opts?.contentTypes ?? CONTENT_TYPES_XML);

  if (opts?.docRels) {
    zip.set("word/_rels/document.xml.rels", opts.docRels);
  }
  if (opts?.footerXml) {
    zip.set("word/footer1.xml", opts.footerXml);
  }
  if (opts?.footerRels) {
    zip.set("word/_rels/footer1.xml.rels", opts.footerRels);
  }
  if (opts?.customXml) {
    zip.set("docProps/custom.xml", opts.customXml);
  }
  if (opts?.coreXml) {
    zip.set("docProps/core.xml", opts.coreXml);
  }
  if (opts?.appXml) {
    zip.set("docProps/app.xml", opts.appXml);
  }
  for (const [path, contents] of Object.entries(opts?.additionalFiles ?? {})) {
    zip.set(path, contents);
  }

  return zip
    .generate({ compression: "store" })
    .then((archive) => archive.buffer);
};

const readZipFile = async (
  buffer: ArrayBuffer | Uint8Array,
  path: string,
): Promise<string | null> => {
  const zip = await ZipArchive.read(buffer);
  const file = zip.entry(path);
  if (!file) {
    return null;
  }
  return file.text();
};

const isWellFormedXml = (xml: string): boolean =>
  Result.try(() => new SaxesParser().write(xml).close()).isOk();

// ── Tests ───────────────────────────────────────────────

describe("isStampableDocx", () => {
  test("returns true for DOCX up to the document limit", () => {
    expect(isStampableDocx(DOCX_MIME_TYPE, 1024)).toBe(true);
    expect(
      isStampableDocx(DOCX_MIME_TYPE, FILE_SIZE_LIMIT_BYTES.document),
    ).toBe(true);
  });

  test("returns false for non-DOCX mime type", () => {
    expect(isStampableDocx("application/pdf", 1024)).toBe(false);
  });

  test("returns false for files over the document limit", () => {
    expect(
      isStampableDocx(DOCX_MIME_TYPE, FILE_SIZE_LIMIT_BYTES.document + 1),
    ).toBe(false);
  });
});

describe("injectStamp", () => {
  const stamp = "2026/001/015.v3";
  const code = "kx8mq2n4p3";
  const baseUrl = "https://stella.legal";

  test("injects custom properties into new DOCX", async () => {
    const docx = await makeDocx();
    const stamped = await injectStamp(docx, stamp, code, baseUrl);

    const customXml = await readZipFile(stamped, "docProps/custom.xml");
    expect(customXml).not.toBeNull();
    expect(customXml).toContain("stella-ref");
    expect(customXml).toContain(stamp);
    expect(customXml).toContain("stella-code");
    expect(customXml).toContain(code);
  });

  test("keeps the stella reference when ordinary metadata is removed", async () => {
    const docx = await makeDocx({
      appXml:
        '<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Company>Secret Company</Company><TotalTime>12</TotalTime></Properties>',
      coreXml:
        '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Secret Author</dc:creator></cp:coreProperties>',
      customXml:
        '<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="client"><vt:lpwstr>Secret Client</vt:lpwstr></property></Properties>',
    });
    const stamped = await injectStamp(docx, stamp, code, baseUrl);
    const scrubbed = await scrubDocumentProperties({
      bytes: stamped,
      mimeType: DOCX_MIME_TYPE,
    });

    if (scrubbed.status !== "scrubbed") {
      throw new Error(`Expected scrubbed DOCX, got ${scrubbed.status}`);
    }

    const appXml = await readZipFile(scrubbed.bytes, "docProps/app.xml");
    const coreXml = await readZipFile(scrubbed.bytes, "docProps/core.xml");
    const customXml = await readZipFile(scrubbed.bytes, "docProps/custom.xml");
    const footer = await readZipFile(scrubbed.bytes, "word/footer1.xml");
    expect(appXml).not.toContain("Secret Company");
    expect(coreXml).not.toContain("Secret Author");
    expect(customXml).toContain(stamp);
    expect(customXml).toContain(code);
    expect(customXml).not.toContain("Secret Client");
    expect(footer).toContain(stamp);
    expect(footer).toContain(`stl:${code}`);
  });

  test("injects footer into DOCX without existing footer", async () => {
    const docx = await makeDocx();
    const stamped = await injectStamp(docx, stamp, code, baseUrl);

    const footer = await readZipFile(stamped, "word/footer1.xml");
    expect(footer).not.toBeNull();
    expect(footer).toContain("stella_dms_ref");
    expect(footer).toContain(stamp);
    expect(footer).toContain(`stl:${code}`);
  });

  test("adds footer reference to document.xml sectPr", async () => {
    const docx = await makeDocx();
    const stamped = await injectStamp(docx, stamp, code, baseUrl);

    const docXml = await readZipFile(stamped, "word/document.xml");
    expect(docXml).toContain("footerReference");
    expect(docXml).toContain("rId_stella_footer");
  });

  test("creates hyperlink in footer rels", async () => {
    const docx = await makeDocx();
    const stamped = await injectStamp(docx, stamp, code, baseUrl);

    const rels = await readZipFile(stamped, "word/_rels/footer1.xml.rels");
    expect(rels).not.toBeNull();
    expect(rels).toContain(`https://stella.legal/verify/${code}`);
  });

  test("updates Content_Types for custom properties", async () => {
    const docx = await makeDocx();
    const stamped = await injectStamp(docx, stamp, code, baseUrl);

    const ct = await readZipFile(stamped, "[Content_Types].xml");
    expect(ct).toContain("custom-properties");
  });

  test("appends to existing footer without removing content", async () => {
    const relNs =
      "http://schemas.openxmlformats.org/package/2006/relationships";
    const footerRelType =
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer";

    const docx = await makeDocx({
      footerXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
        "<w:p><w:r><w:t>Existing footer</w:t></w:r></w:p>",
        "</w:ftr>",
      ].join("\n"),
      docRels: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<Relationships xmlns="${relNs}">`,
        `  <Relationship Id="rId1" Type="${footerRelType}" Target="footer1.xml"/>`,
        "</Relationships>",
      ].join("\n"),
    });

    const stamped = await injectStamp(docx, stamp, code, baseUrl);

    const footer = await readZipFile(stamped, "word/footer1.xml");
    expect(footer).toContain("Existing footer");
    expect(footer).toContain("stella_dms_ref");
    expect(footer).toContain(stamp);
  });

  test("updates a footer paragraph containing commented markup", async () => {
    const relNs =
      "http://schemas.openxmlformats.org/package/2006/relationships";
    const footerRelType =
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer";
    const docx = await makeDocx({
      footerXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
        '<w:p><!-- <w:p> --><w:bookmarkStart w:id="0" w:name="stella_dms_ref"/><w:r><w:t xml:space="preserve">2025/9.v1  </w:t></w:r><w:r><w:t>stl:abcdefghjk</w:t></w:r><w:bookmarkEnd w:id="0"/></w:p>',
        "</w:ftr>",
      ].join(""),
      docRels: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<Relationships xmlns="${relNs}">`,
        `<Relationship Id="rId1" Type="${footerRelType}" Target="footer1.xml"/>`,
        "</Relationships>",
      ].join(""),
    });

    const stamped = await injectStamp(docx, stamp, code, baseUrl);
    const footer = await readZipFile(stamped, "word/footer1.xml");

    expect(isWellFormedXml(footer ?? "")).toBe(true);
    expect(isWellFormedXml(`${footer ?? ""}</w:p>`)).toBe(false);
    expect(footer).not.toMatch(/2025\/9|abcdefghjk/u);
    expect(footer).toContain(stamp);
  });

  test("a stamp inside a text box is replaced and the box stays", async () => {
    const relNs =
      "http://schemas.openxmlformats.org/package/2006/relationships";
    const footerRelType =
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer";
    const docx = await makeDocx({
      footerXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
        '<w:p w:rsidR="outer"><w:pPr/><w:r><w:txbxContent>',
        '<w:p><w:bookmarkStart w:id="0" w:name="stella_dms_ref"/><w:r><w:t xml:space="preserve">2025/9.v1  </w:t></w:r><w:r><w:t>stl:abcdefghjk</w:t></w:r><w:bookmarkEnd w:id="0"/></w:p>',
        "</w:txbxContent></w:r></w:p>",
        "</w:ftr>",
      ].join(""),
      docRels: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<Relationships xmlns="${relNs}">`,
        `<Relationship Id="rId1" Type="${footerRelType}" Target="footer1.xml"/>`,
        "</Relationships>",
      ].join(""),
    });

    const stamped = await injectStamp(docx, stamp, code, baseUrl);
    const footer = await readZipFile(stamped, "word/footer1.xml");

    expect(isWellFormedXml(footer ?? "")).toBe(true);
    expect(isWellFormedXml(`${footer ?? ""}</w:p>`)).toBe(false);
    expect(footer).toContain(
      '<w:p w:rsidR="outer"><w:pPr/><w:r><w:txbxContent>',
    );
    expect(footer).not.toMatch(/2025\/9|abcdefghjk/u);
    expect(footer).toContain(stamp);
    // The box, the paragraph it has to hold, and the new line.
    expect(footer?.match(/<w:p(?:\s|>)/gu)).toHaveLength(3);
  });

  test("stamps every footer variant referenced across document sections once", async () => {
    const relNs =
      "http://schemas.openxmlformats.org/package/2006/relationships";
    const footerRelType =
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer";
    const footerXml = (label: string): string =>
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
        `<w:p><w:r><w:t>${label}</w:t></w:r></w:p>`,
        "</w:ftr>",
      ].join("\n");
    const documentXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
      "<w:body>",
      "<w:p><w:r><w:t>Section one</w:t></w:r><w:pPr><w:sectPr>",
      '  <w:footerReference w:type="first" r:id="rIdFirst"/>',
      '  <w:footerReference w:type="default" r:id="rIdShared"/>',
      "  <w:titlePg/>",
      "</w:sectPr></w:pPr></w:p>",
      "<w:p><w:r><w:t>Section two</w:t></w:r></w:p>",
      "<w:sectPr>",
      '  <w:footerReference w:type="even" r:id="rIdEven"/>',
      '  <w:footerReference w:type="default" r:id="rIdSharedAgain"/>',
      '  <w:footerReference w:type="first" r:id="rIdSecondFirst"/>',
      "  <w:titlePg/>",
      "</w:sectPr>",
      "</w:body>",
      "</w:document>",
    ].join("\n");
    const docRels = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<Relationships xmlns="${relNs}">`,
      `  <Relationship Id="rIdFirst" Type="${footerRelType}" Target="footer1.xml"/>`,
      `  <Relationship Id="rIdShared" Type="${footerRelType}" Target="footer2.xml"/>`,
      `  <Relationship Id="rIdEven" Type="${footerRelType}" Target="footer3.xml"/>`,
      `  <Relationship Id="rIdSharedAgain" Type="${footerRelType}" Target="footer2.xml"/>`,
      `  <Relationship Id="rIdSecondFirst" Type="${footerRelType}" Target="footer4.xml"/>`,
      "</Relationships>",
    ].join("\n");
    const docx = await makeDocx({
      documentXml,
      docRels,
      additionalFiles: {
        "word/footer1.xml": footerXml("First page footer"),
        "word/footer2.xml": footerXml("Shared default footer"),
        "word/footer3.xml": footerXml("Even page footer"),
        "word/footer4.xml": footerXml("Second first page footer"),
      },
    });

    const stamped = await injectStamp(docx, stamp, code, baseUrl);
    const bookmarkIds = new Set<string>();
    const bookmarkNames = new Set<string>();

    for (const footerNumber of [1, 2, 3, 4]) {
      const footer = await readZipFile(
        stamped,
        `word/footer${footerNumber}.xml`,
      );
      expect(footer).toContain(stamp);
      expect(footer).toContain(`stl:${code}`);
      expect(footer?.match(/stella_dms_ref/gu)).toHaveLength(1);
      const bookmarkId = /<w:bookmarkStart\b[^>]*w:id="(?<id>\d+)"/u.exec(
        footer ?? "",
      )?.groups?.["id"];
      const bookmarkName =
        /<w:bookmarkStart\b[^>]*w:name="(?<name>stella_dms_ref_\d+)"/u.exec(
          footer ?? "",
        )?.groups?.["name"];
      expect(bookmarkId).toBeDefined();
      expect(bookmarkName).toBeDefined();
      if (bookmarkId !== undefined) {
        bookmarkIds.add(bookmarkId);
      }
      if (bookmarkName !== undefined) {
        bookmarkNames.add(bookmarkName);
      }
    }
    expect(bookmarkIds).toHaveLength(4);
    expect(bookmarkNames).toHaveLength(4);
  });

  test("rejects an unbounded number of referenced footer parts", async () => {
    const footerCount = LIMITS.docxStampFooterPartsMax + 1;
    const footerRelType =
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer";
    const footerReferences = Array.from(
      { length: footerCount },
      (_, index) =>
        `<w:footerReference w:type="default" r:id="rId${String(index)}"/>`,
    );
    const relationships = Array.from(
      { length: footerCount },
      (_, index) =>
        `<Relationship Id="rId${String(index)}" Type="${footerRelType}" Target="footer${String(index)}.xml"/>`,
    );
    const docx = await makeDocx({
      documentXml: [
        `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
        "<w:body><w:sectPr>",
        ...footerReferences,
        "</w:sectPr></w:body></w:document>",
      ].join("\n"),
      docRels: [
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
        ...relationships,
        "</Relationships>",
      ].join("\n"),
      additionalFiles: Object.fromEntries(
        relationships.map((_, index) => [
          `word/footer${String(index)}.xml`,
          `<w:ftr xmlns:w="${W_NS}"/>`,
        ]),
      ),
    });

    expect(
      await rejectionOf(injectStamp(docx, stamp, code, baseUrl)),
    ).toMatchObject({
      _tag: "DocxStampError",
      reason: "too-many-footer-parts",
    });
  });

  test("idempotent: updates existing stella stamp", async () => {
    const docx = await makeDocx();
    const first = await injectStamp(
      docx,
      "2026/001/001.v1",
      "aaaaaaaaaa",
      baseUrl,
    );
    const second = await injectStamp(first, stamp, code, baseUrl);

    const footer = await readZipFile(second, "word/footer1.xml");
    expect(footer).toContain(stamp);
    expect(footer).not.toContain("2026/001/001.v1");
    const bookmarkCount = (footer?.match(/stella_dms_ref/gu) ?? []).length;
    expect(bookmarkCount).toBeLessThanOrEqual(2);

    const customXml = await readZipFile(second, "docProps/custom.xml");
    expect(customXml).toContain(stamp);
    expect(customXml).toContain(code);
    expect(customXml).not.toContain("aaaaaaaaaa");
  });

  test("updates existing custom properties", async () => {
    const fmtid = "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}";
    const propsNs =
      "http://schemas.openxmlformats.org/officeDocument/2006/custom-properties";
    const vtNs =
      "http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes";

    const docx = await makeDocx({
      customXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<Properties xmlns="${propsNs}" xmlns:vt="${vtNs}">`,
        `  <property fmtid="${fmtid}" pid="2" name="stella-ref">`,
        "    <vt:lpwstr>old/ref</vt:lpwstr>",
        "  </property>",
        `  <property fmtid="${fmtid}" pid="3" name="stella-code">`,
        "    <vt:lpwstr>oldcode123</vt:lpwstr>",
        "  </property>",
        "</Properties>",
      ].join("\n"),
    });

    const stamped = await injectStamp(docx, stamp, code, baseUrl);
    const customXml = await readZipFile(stamped, "docProps/custom.xml");
    expect(customXml).toContain(stamp);
    expect(customXml).toContain(code);
    expect(customXml).not.toContain("old/ref");
    expect(customXml).not.toContain("oldcode123");
  });
});

describe("special replacement patterns in dynamic values", () => {
  // Workspace `reference` (the source of `stamp`) is free-form user text
  // (see apps/api/src/handlers/workspaces/update-by-id.ts), so it can contain
  // sequences that String.prototype.replace treats specially inside a
  // *replacement* string: $& = the whole match, $' = text after the match,
  // etc. A naive `.replace(needle, dynamicString)` call would silently splice
  // in matched/surrounding XML instead of the literal stamp text. These
  // cases exercise every dynamic-value splice site (custom property upsert,
  // footer paragraph creation and update) with both patterns.
  const baseUrl = "https://stella.legal";
  const specialPatterns = ["$&", "$'"];

  const expectedEscape = (value: string): string =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");

  for (const pattern of specialPatterns) {
    test(`stamp containing "${pattern}" survives injecting into a fresh DOCX`, async () => {
      const stamp = `2026/001/015${pattern}.v3`;
      const code = "kx8mq2n4p3";
      const docx = await makeDocx();
      const stamped = await injectStamp(docx, stamp, code, baseUrl);

      const customXml = await readZipFile(stamped, "docProps/custom.xml");
      expect(customXml).toContain(expectedEscape(stamp));
      expect(customXml?.match(/<\/Properties>/gu)).toHaveLength(1);

      const footer = await readZipFile(stamped, "word/footer1.xml");
      expect(footer).toContain(expectedEscape(stamp));
      expect(footer?.match(/<\/w:ftr>/gu)).toHaveLength(1);
    });

    test(`stamp containing "${pattern}" survives updating an existing stamp`, async () => {
      const stamp = `2026/002/099${pattern}.v1`;
      const code = "abcdefghjk";
      const docx = await makeDocx();
      const first = await injectStamp(
        docx,
        "2026/001/001.v1",
        "aaaaaaaaaa",
        baseUrl,
      );
      const second = await injectStamp(first, stamp, code, baseUrl);

      const customXml = await readZipFile(second, "docProps/custom.xml");
      expect(customXml).toContain(expectedEscape(stamp));
      expect(customXml?.match(/<\/Properties>/gu)).toHaveLength(1);

      const footer = await readZipFile(second, "word/footer1.xml");
      expect(footer).toContain(expectedEscape(stamp));
      expect(footer?.match(/<\/w:ftr>/gu)).toHaveLength(1);
    });
  }
});

describe("extractStamp", () => {
  const stamp = "2026/001/015.v3";
  const code = "kx8mq2n4p3";
  const fmtid = "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}";
  const propsNs =
    "http://schemas.openxmlformats.org/officeDocument/2006/custom-properties";
  const vtNs =
    "http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes";

  test("extracts from custom properties", async () => {
    const docx = await makeDocx({
      customXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<Properties xmlns="${propsNs}" xmlns:vt="${vtNs}">`,
        `  <property fmtid="${fmtid}" pid="2" name="stella-ref">`,
        `    <vt:lpwstr>${stamp}</vt:lpwstr>`,
        "  </property>",
        `  <property fmtid="${fmtid}" pid="3" name="stella-code">`,
        `    <vt:lpwstr>${code}</vt:lpwstr>`,
        "  </property>",
        "</Properties>",
      ].join("\n"),
    });

    const result = await extractStamp(docx);
    expect(result.stamp).toBe(stamp);
    expect(result.verificationCode).toBe(code);
  });

  test("falls back to footer bookmark", async () => {
    const docx = await makeDocx({
      footerXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
        "<w:p>",
        '  <w:bookmarkStart w:id="0" w:name="stella_dms_ref"/>',
        "  <w:r><w:rPr/>",
        `    <w:t xml:space="preserve">${stamp}  </w:t>`,
        "  </w:r>",
        '  <w:hyperlink r:id="rId1">',
        `    <w:r><w:t>stl:${code}</w:t></w:r>`,
        "  </w:hyperlink>",
        '  <w:bookmarkEnd w:id="0"/>',
        "</w:p>",
        "</w:ftr>",
      ].join("\n"),
    });

    const result = await extractStamp(docx);
    expect(result.stamp).toBe(stamp);
    expect(result.verificationCode).toBe(code);
  });

  test("returns nulls for plain DOCX", async () => {
    const docx = await makeDocx();
    const result = await extractStamp(docx);
    expect(result.stamp).toBeNull();
    expect(result.verificationCode).toBeNull();
  });

  test("round-trip: inject then extract", async () => {
    const docx = await makeDocx();
    const stamped = await injectStamp(
      docx,
      stamp,
      code,
      "https://stella.legal",
    );
    const result = await extractStamp(stamped);
    expect(result.stamp).toBe(stamp);
    expect(result.verificationCode).toBe(code);
  });

  test("custom properties take priority over footer", async () => {
    const docx = await makeDocx({
      customXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<Properties xmlns="${propsNs}" xmlns:vt="${vtNs}">`,
        `  <property fmtid="${fmtid}" pid="2" name="stella-code">`,
        "    <vt:lpwstr>propscode99</vt:lpwstr>",
        "  </property>",
        "</Properties>",
      ].join("\n"),
      footerXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
        "<w:p>",
        '  <w:bookmarkStart w:id="0" w:name="stella_dms_ref"/>',
        "  <w:r>",
        `    <w:t xml:space="preserve">${stamp}  </w:t>`,
        "  </w:r>",
        '  <w:hyperlink r:id="rId1">',
        "    <w:r><w:t>stl:footercode</w:t></w:r>",
        "  </w:hyperlink>",
        '  <w:bookmarkEnd w:id="0"/>',
        "</w:p>",
        "</w:ftr>",
      ].join("\n"),
    });

    const result = await extractStamp(docx);
    expect(result.verificationCode).toBe("propscode99");
  });
});

describe("stripStamp", () => {
  const stamp = "2026/001/015.v3";
  const code = "kx8mq2n4p3";
  const baseUrl = "https://stella.legal";
  const fmtid = "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}";
  const propsNs =
    "http://schemas.openxmlformats.org/officeDocument/2006/custom-properties";
  const vtNs =
    "http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes";

  const stampedDocx = async (): Promise<ArrayBuffer> =>
    await injectStamp(await makeDocx(), stamp, code, baseUrl);

  const stripped = async (docx: ArrayBuffer): Promise<ArrayBuffer> =>
    (await stripStamp(docx)) ??
    panic("the stamped fixture carried no reference to strip");

  test("round trip: a stamped DOCX comes back carrying nothing", async () => {
    const result = await stripped(await stampedDocx());

    expect(await extractStamp(result)).toEqual({
      stamp: null,
      verificationCode: null,
    });
    expect(await readZipFile(result, "docProps/custom.xml")).toBeNull();
    expect(await readZipFile(result, "word/footer1.xml")).not.toContain(
      "stella_dms_ref",
    );
    expect(await stripStamp(result)).toBeNull();
  });

  test("keeps both grouped text boxes beside a footer stamp", async () => {
    const zip = await ZipArchive.read(await stampedDocx());
    const path = "word/footer1.xml";
    const footer = (await zip.entry(path)?.text()) ?? panic("Missing footer");
    const box = (text: string) =>
      `<v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape>`;
    const group = `<w:p><w:r><w:pict xmlns:v="urn:schemas-microsoft-com:vml"><v:group>${box("Rent")}${box("Terms")}</v:group></w:pict></w:r></w:p>`;
    zip.set(
      path,
      footer.replace("</w:ftr>", () => `${group}</w:ftr>`),
    );
    const result = await stripped((await zip.generate()).buffer);
    const xml = await readZipFile(result, path);
    expect(xml).toContain(group);
    expect(xml).not.toContain("stella_dms_ref");
  });

  test("drops the part declarations with the last custom property", async () => {
    const result = await stripped(await stampedDocx());

    expect(await readZipFile(result, "[Content_Types].xml")).not.toContain(
      "custom.xml",
    );
    expect(await readZipFile(result, "_rels/.rels")).not.toContain(
      "custom.xml",
    );
  });

  test("drops the verification hyperlink relationship", async () => {
    const result = await stripped(await stampedDocx());

    expect(
      await readZipFile(result, "word/_rels/footer1.xml.rels"),
    ).not.toContain("rId_stella_vcode");
  });

  test("keeps custom properties the author set", async () => {
    const docx = await makeDocx({
      customXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<Properties xmlns="${propsNs}" xmlns:vt="${vtNs}">`,
        `  <property fmtid="${fmtid}" pid="2" name="Matter partner">`,
        '    <vt:lpwstr>Nováková kept name="stella-ref" as text</vt:lpwstr>',
        "  </property>",
        `  <property fmtid="${fmtid}" pid="3" name="stella-ref">`,
        `    <vt:lpwstr>${stamp}</vt:lpwstr>`,
        "  </property>",
        `  <property fmtid="${fmtid}" pid="4" name="stella-code">`,
        `    <vt:lpwstr>${code}</vt:lpwstr>`,
        "  </property>",
        "</Properties>",
      ].join("\n"),
    });

    const customXml = await readZipFile(
      await stripped(docx),
      "docProps/custom.xml",
    );
    expect(customXml).toContain("Matter partner");
    expect(customXml).toContain('Nováková kept name="stella-ref" as text');
    expect(customXml?.split('name="stella-ref"')).toHaveLength(2);
    expect(customXml).not.toContain('name="stella-code"');
  });

  test("removes every duplicate stella custom property", async () => {
    const docx = await makeDocx({
      customXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<Properties xmlns="${propsNs}" xmlns:vt="${vtNs}">`,
        `  <property fmtid="${fmtid}" pid="2" name="Matter partner">`,
        "    <vt:lpwstr>Nováková</vt:lpwstr>",
        "  </property>",
        `  <property fmtid="${fmtid}" pid="3" name="stella-ref">`,
        `    <vt:lpwstr>${stamp}</vt:lpwstr>`,
        "  </property>",
        `  <property fmtid="${fmtid}" pid="4" name="stella-code">`,
        `    <vt:lpwstr>${code}</vt:lpwstr>`,
        "  </property>",
        `  <property fmtid="${fmtid}" pid="5" name="stella-ref">`,
        "    <vt:lpwstr>2025/900/001.v1</vt:lpwstr>",
        "  </property>",
        `  <property fmtid="${fmtid}" pid="6" name="stella-code">`,
        "    <vt:lpwstr>mnpqrstuvw</vt:lpwstr>",
        "  </property>",
        "</Properties>",
      ].join("\n"),
    });

    const result = await stripped(docx);
    const customXml = await readZipFile(result, "docProps/custom.xml");

    expect(customXml).toContain("Matter partner");
    expect(customXml).not.toContain("stella-ref");
    expect(customXml).not.toContain("stella-code");
    expect(await extractStamp(result)).toEqual({
      stamp: null,
      verificationCode: null,
    });
  });

  test("removes every duplicated stamped footer paragraph", async () => {
    const stampedParagraph = (bookmarkId: number): string =>
      [
        "<w:p>",
        `  <w:bookmarkStart w:id="${String(bookmarkId)}" w:name="stella_dms_ref"/>`,
        `  <w:r><w:t xml:space="preserve">${stamp}  </w:t></w:r>`,
        '  <w:hyperlink r:id="rId_stella_vcode">',
        `    <w:r><w:t>stl:${code}</w:t></w:r>`,
        "  </w:hyperlink>",
        `  <w:bookmarkEnd w:id="${String(bookmarkId)}"/>`,
        "</w:p>",
      ].join("\n");
    const docx = await makeDocx({
      footerXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
        stampedParagraph(0),
        stampedParagraph(1),
        "</w:ftr>",
      ].join("\n"),
      footerRels: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
        '  <Relationship Id="rId_stella_vcode" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://stella.legal/v/kx8mq2n4p3" TargetMode="External"/>',
        "</Relationships>",
      ].join("\n"),
    });

    const result = await stripped(docx);
    const footer = await readZipFile(result, "word/footer1.xml");

    expect(footer).not.toContain("stella_dms_ref");
    expect(footer).not.toContain(`stl:${code}`);
    expect(
      await readZipFile(result, "word/_rels/footer1.xml.rels"),
    ).not.toContain("rId_stella_vcode");
    expect(await extractStamp(result)).toEqual({
      stamp: null,
      verificationCode: null,
    });
  });

  test("keeps edited footer text without stella's machine metadata", async () => {
    const docx = await makeDocx({
      footerXml: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">`,
        "<w:p>",
        '  <w:bookmarkStart w:id="0" w:name="stella_dms_ref"/>',
        '  <w:bookmarkStart w:id="1" w:name="stella_dms_ref"/>',
        `  <w:r><w:t xml:space="preserve">Draft — ${stamp}  </w:t></w:r>`,
        '  <w:hyperlink r:id="rId_stella_vcode">',
        `    <w:r><w:t>stl:${code.slice(0, 5)}</w:t></w:r>`,
        `    <w:r><w:t>${code.slice(5)} (do not send)</w:t></w:r>`,
        "  </w:hyperlink>",
        "  <w:r><w:t> and </w:t></w:r>",
        "  <w:r><w:t>author token stl:abcdefghjk </w:t></w:r>",
        '  <w:hyperlink r:id="rId_stella_vcode">',
        "    <w:r><w:t>stl:mnpqrstuvw (keep this note)</w:t></w:r>",
        "  </w:hyperlink>",
        '  <w:bookmarkEnd w:id="1"/>',
        '  <w:bookmarkEnd w:id="0"/>',
        "</w:p>",
        "</w:ftr>",
      ].join("\n"),
      footerRels: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
        '  <Relationship Id="rId_stella_vcode" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://stella.legal/v/kx8mq2n4p3" TargetMode="External"/>',
        "</Relationships>",
      ].join("\n"),
    });

    const result = await stripped(docx);
    const footer = await readZipFile(result, "word/footer1.xml");

    expect(footer).toContain(`Draft — ${stamp}`);
    expect(footer).toContain("(do not send)");
    expect(footer).toContain("(keep this note)");
    expect(footer).toContain("author token stl:abcdefghjk");
    expect(footer).not.toContain("stella_dms_ref");
    expect(footer).not.toContain("<w:hyperlink");
    expect(
      [...(footer?.matchAll(/<w:t[^>]*>(?<text>[^<]*)<\/w:t>/gu) ?? [])]
        .map((match) => match.groups?.["text"] ?? "")
        .join(""),
    ).not.toContain(`stl:${code}`);
    expect(footer).not.toContain("stl:mnpqrstuvw");
    expect(
      await readZipFile(result, "word/_rels/footer1.xml.rels"),
    ).not.toContain("rId_stella_vcode");
    expect(await extractStamp(result)).toEqual({
      stamp: null,
      verificationCode: null,
    });
  });

  test("returns null for a DOCX that carries no reference", async () => {
    expect(await stripStamp(await makeDocx())).toBeNull();
  });

  test("does not rewrite a non-DOCX OOXML archive", async () => {
    const { mainPartContentType, mainPartPath } =
      DESKTOP_EDIT_FILE_TYPE_CONFIG.xlsx;
    const zip = new ZipArchive();
    zip.set(
      "[Content_Types].xml",
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
        `  <Override PartName="/${mainPartPath}" ContentType="${mainPartContentType}"/>`,
        "</Types>",
      ].join("\n"),
    );
    zip.set(mainPartPath, "<workbook/>");
    zip.set(
      "docProps/custom.xml",
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<Properties xmlns="${propsNs}" xmlns:vt="${vtNs}">`,
        `  <property fmtid="${fmtid}" pid="2" name="stella-code">`,
        `    <vt:lpwstr>${code}</vt:lpwstr>`,
        "  </property>",
        "</Properties>",
      ].join("\n"),
    );

    expect(
      await stripStamp((await zip.generate({ compression: "store" })).buffer),
    ).toBeNull();
  });

  test("returns null for a corrupt archive", async () => {
    expect(await stripStamp(new TextEncoder().encode("not a zip"))).toBeNull();
  });

  test("re-stamping a stripped file yields the same reference again", async () => {
    const result = await stripped(await stampedDocx());
    const restamped = await injectStamp(result, stamp, code, baseUrl);

    expect(await extractStamp(restamped)).toEqual({
      stamp,
      verificationCode: code,
    });
  });
});

// ── Spellings of a package ──────────────────────────────

const PROPERTIES_NS =
  "http://schemas.openxmlformats.org/officeDocument/2006/custom-properties";
const VARIANT_NS =
  "http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes";
const RELATIONSHIPS_NS =
  "http://schemas.openxmlformats.org/package/2006/relationships";

const reference = (value: string): string =>
  Array.from(
    value,
    (character) =>
      `&#x${(character.codePointAt(0) ?? panic("A character has no code")).toString(16)};`,
  ).join("");

const escaped = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** Ways XML has of writing one and the same text. */
const TEXT_SPELLINGS = [
  escaped,
  reference,
  (value: string) => `<![CDATA[${value}]]>`,
  (value: string) => `<!-- - -->${escaped(value)}`,
] as const;

const tagSpelling = fc.record({
  isReversed: fc.boolean(),
  quote: fc.constantFrom('"', "'"),
  gap: fc.constantFrom(" ", "\n    "),
  equals: fc.constantFrom("=", " = "),
});
type TagSpelling =
  typeof tagSpelling extends fc.Arbitrary<infer Spelling> ? Spelling : never;

const openTag = (
  name: string,
  attributes: readonly (readonly [string, string])[],
  { isReversed, quote, gap, equals }: TagSpelling,
): string => {
  const ordered = isReversed ? attributes.toReversed() : attributes;
  return `<${name}${ordered
    .map(([key, value]) => `${gap}${key}${equals}${quote}${value}${quote}`)
    .join("")}`;
};

type ListOptions = {
  prefix: string;
  name: string;
  namespace: string;
  items: readonly string[];
};

const listXml = ({ prefix, name, namespace, items }: ListOptions): string => {
  const declaration = prefix === "" ? "xmlns" : `xmlns:${prefix.slice(0, -1)}`;
  const start = `<${prefix}${name} ${declaration}="${namespace}"`;
  return items.length === 0
    ? `${start}/>`
    : `${start}>\n${items.join("\n")}\n</${prefix}${name}>`;
};

const codeArbitrary = fc
  .array(fc.constantFrom(...Array.from(VERIFICATION_CODE_ALPHABET)), {
    minLength: 10,
    maxLength: 10,
  })
  .map((characters) => characters.join(""));

const customProperty = fc.record({
  spelling: tagSpelling,
  writeText: fc.constantFrom(...TEXT_SPELLINGS),
  value: fc.constantFrom("Nováková", 'name="stella-ref"', "5 > 4 & 3", "x"),
});

const listPrefix = fc.constantFrom("", "op:");

/** Name and value of every custom property, as another XML reader has them. */
const propertiesOf = (xml: string | null): string[][] =>
  xml === null
    ? []
    : slimdom
        .parseXmlDocument(xml)
        .getElementsByTagNameNS(PROPERTIES_NS, "property")
        .map((property) => [
          property.getAttribute("name") ?? "",
          property.getElementsByTagNameNS(VARIANT_NS, "lpwstr").at(0)
            ?.textContent ?? "",
        ]);

const relationshipsOf = (xml: string | null): (string | null)[][] =>
  xml === null
    ? []
    : slimdom
        .parseXmlDocument(xml)
        .getElementsByTagNameNS(RELATIONSHIPS_NS, "Relationship")
        .map((relationship) =>
          ["Id", "Type", "Target"].map((name) =>
            relationship.getAttribute(name),
          ),
        );

const partText = async (
  docx: ArrayBuffer | Uint8Array,
  path: string,
): Promise<string> =>
  (await readZipFile(docx, path)) ?? panic(`The package has no ${path}`);

describe("spellings of one package", () => {
  const next = { stamp: "2026/002 & more.v2", code: "kx8mq2n4p3" };
  const baseUrl = "https://stella.legal";

  test("a reference among the custom properties is read, replaced and removed", async () => {
    await assertProperty(
      "a reference among the custom properties is read, replaced and removed",
      fc.property(
        fc.record({
          prefix: listPrefix,
          rootTarget: fc.constantFrom("", "/"),
          stamp: fc.constantFrom("2026/001/015.v3", "Smith & Co 1.v1"),
          code: codeArbitrary,
          authors: fc.array(customProperty, { maxLength: 3 }),
          carried: fc.tuple(customProperty, customProperty),
          earlier: fc.nat({ max: 3 }),
          comment: fc.constantFrom(
            "",
            '<!-- <property name="stella-code"/> -->',
          ),
        }),
        async (written) => {
          const { prefix, stamp, code, authors, carried } = written;
          const property = (
            { spelling, writeText }: (typeof authors)[number],
            { name, value, pid }: { name: string; value: string; pid: number },
          ): string =>
            `${openTag(
              `${prefix}property`,
              [
                ["fmtid", "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}"],
                ["pid", String(pid)],
                ["name", name],
              ],
              spelling,
            )}><vt:lpwstr>${writeText(value)}</vt:lpwstr></${prefix}property>`;
          const own = authors.map((author, index) => ({
            name: `Field ${String(index)}`,
            value: author.value,
          }));
          const items = authors.map((author, index) =>
            property(author, {
              name: `Field ${String(index)}`,
              value: author.value,
              pid: index + 2,
            }),
          );
          items.splice(
            written.earlier,
            0,
            property(carried[0], { name: "stella-ref", value: stamp, pid: 90 }),
            written.comment,
            property(carried[1], { name: "stella-code", value: code, pid: 91 }),
          );
          const docx = await makeDocx({
            contentTypes: CONTENT_TYPES_XML.replace(
              "</Types>",
              '<Override PartName="/docProps/custom.xml" ContentType="x"/></Types>',
            ),
            customXml: listXml({
              prefix,
              name: "Properties",
              namespace: `${PROPERTIES_NS}" xmlns:vt="${VARIANT_NS}`,
              items,
            }),
            additionalFiles: {
              "_rels/.rels": listXml({
                prefix,
                name: "Relationships",
                namespace: RELATIONSHIPS_NS,
                items: [
                  `${openTag(
                    `${prefix}Relationship`,
                    [
                      ["Id", "rId1"],
                      ["Type", "x"],
                      ["Target", `${written.rootTarget}docProps/custom.xml`],
                    ],
                    carried[0].spelling,
                  )}/>`,
                ],
              }),
            },
          });
          const ownProperties = own.map(({ name, value }) => [name, value]);

          expect(await extractStamp(docx)).toEqual({
            stamp,
            verificationCode: code,
          });

          const restamped = await injectStamp(
            docx,
            next.stamp,
            next.code,
            baseUrl,
          );
          expect(await extractStamp(restamped)).toEqual({
            stamp: next.stamp,
            verificationCode: next.code,
          });
          expect(
            propertiesOf(await readZipFile(restamped, "docProps/custom.xml")),
          ).toEqual([
            ...ownProperties,
            ["stella-ref", next.stamp],
            ["stella-code", next.code],
          ]);

          const stripped =
            (await stripStamp(docx)) ?? panic("Nothing was stripped");
          expect(await extractStamp(stripped)).toEqual({
            stamp: null,
            verificationCode: null,
          });
          expect(
            propertiesOf(await readZipFile(stripped, "docProps/custom.xml")),
          ).toEqual(ownProperties);
          const isDeclared = own.length > 0;
          expect(
            relationshipsOf(await readZipFile(stripped, "_rels/.rels")),
          ).toHaveLength(isDeclared ? 1 : 0);
          expect(
            (await partText(stripped, "[Content_Types].xml")).includes(
              "custom.xml",
            ),
          ).toBe(isDeclared);
        },
      ),
      { numRuns: 100 },
    );
  });

  test("the footers of a document are found and stamped once", async () => {
    await assertProperty(
      "the footers of a document are found and stamped once",
      fc.property(
        fc.record({
          prefix: listPrefix,
          spelling: tagSpelling,
          targetRoot: fc.constantFrom("", "/word/"),
          footers: fc.nat({ max: 3 }),
          times: fc.integer({ min: 1, max: 2 }),
          namespaces: fc.constantFrom(
            { word: W_NS, relationships: R_NS },
            {
              word: "http://purl.oclc.org/ooxml/wordprocessingml/main",
              relationships:
                "http://purl.oclc.org/ooxml/officeDocument/relationships",
            },
          ),
          word: fc.constantFrom("w:", "x:", ""),
          link: fc.constantFrom("r:", "rel:"),
          section: fc.constantFrom("written", "missing"),
        }),
        async ({
          prefix,
          spelling,
          targetRoot,
          footers,
          times,
          namespaces,
          word,
          link,
          section,
        }) => {
          const numbers = Array.from({ length: footers }, (_, index) =>
            String(index + 1),
          );
          const relationships = (items: readonly string[]) =>
            listXml({
              prefix,
              name: "Relationships",
              namespace: RELATIONSHIPS_NS,
              items,
            });
          const wordNamespace = `xmlns${word === "" ? "" : `:${word.slice(0, -1)}`}="${namespaces.word}"`;
          const linkNamespace = `xmlns:${link.slice(0, -1)}="${namespaces.relationships}"`;
          const sections = numbers.map(
            (number) =>
              `<${word}p><${word}pPr><${word}sectPr>${openTag(
                `${word}footerReference`,
                [
                  [`${word}type`, "default"],
                  [`${link}id`, `rId${number}`],
                ],
                spelling,
              )}/></${word}sectPr></${word}pPr></${word}p>`,
          );
          const last = section === "written" ? `<${word}sectPr/>` : "";
          let docx = await makeDocx({
            documentXml: `<${word}document ${wordNamespace}${footers === 0 ? "" : ` ${linkNamespace}`}><${word}body><${word}p/>${sections.join("")}${last}</${word}body></${word}document>`,
            docRels: relationships(
              numbers.map(
                (number) =>
                  `${openTag(
                    `${prefix}Relationship`,
                    [
                      ["Id", `rId${number}`],
                      ["Type", `${namespaces.relationships}/footer`],
                      ["Target", `${targetRoot}footer${number}.xml`],
                    ],
                    spelling,
                  )}/>`,
              ),
            ),
            additionalFiles: Object.fromEntries(
              numbers.flatMap((number) => [
                [
                  `word/footer${number}.xml`,
                  `<${word}ftr ${wordNamespace}><${word}p><${word}r><${word}t>Page ${number}</${word}t></${word}r></${word}p></${word}ftr>`,
                ],
                [`word/_rels/footer${number}.xml.rels`, relationships([])],
              ]),
            ),
          });
          for (let time = 0; time < times; time += 1) {
            docx = await injectStamp(docx, next.stamp, next.code, baseUrl);
          }

          const stamped = numbers.length === 0 ? ["1"] : numbers;
          const paths = (await ZipArchive.read(docx)).paths();
          expect(
            paths.filter((path) => /^word\/footer\d+\.xml$/u.test(path)),
          ).toHaveLength(stamped.length);
          for (const number of stamped) {
            const footer = await partText(docx, `word/footer${number}.xml`);
            expect(footer.split(`stl:${next.code}`)).toHaveLength(2);
            const read = slimdom.parseXmlDocument(footer);
            expect(read.documentElement?.namespaceURI).toBe(namespaces.word);
            const lines = read
              .getElementsByTagNameNS(namespaces.word, "p")
              .filter((line) => line.textContent?.includes(next.stamp));
            expect(lines).toHaveLength(1);
            expect(
              lines[0]
                ?.getElementsByTagNameNS(namespaces.word, "hyperlink")
                .map((link_) =>
                  link_.getAttributeNS(namespaces.relationships, "id"),
                ),
            ).toEqual(["rId_stella_vcode"]);
            expect(
              relationshipsOf(
                await readZipFile(docx, `word/_rels/footer${number}.xml.rels`),
              ),
            ).toEqual([
              [
                "rId_stella_vcode",
                `${namespaces.relationships}/hyperlink`,
                `${baseUrl}/verify/${next.code}`,
              ],
            ]);
          }
          const document = slimdom.parseXmlDocument(
            await partText(docx, "word/document.xml"),
          );
          const declared = new Set(
            relationshipsOf(
              await readZipFile(docx, "word/_rels/document.xml.rels"),
            ).map(([id]) => id),
          );
          const references = document.getElementsByTagNameNS(
            namespaces.word,
            "footerReference",
          );
          expect(references).toHaveLength(stamped.length);
          for (const footerReference of references) {
            expect(declared).toContain(
              footerReference.getAttributeNS(namespaces.relationships, "id"),
            );
            expect(footerReference.parentElement?.localName).toBe("sectPr");
          }
          expect(await extractStamp(docx)).toEqual({
            stamp: next.stamp,
            verificationCode: next.code,
          });
          const unstamped =
            (await stripStamp(docx)) ?? panic("Nothing was stripped");
          for (const number of numbers) {
            expect(
              slimdom
                .parseXmlDocument(
                  await partText(unstamped, `word/footer${number}.xml`),
                )
                .documentElement?.textContent?.trim(),
            ).toBe(`Page ${number}`);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  test("a second stamp line gives way to the new one", async () => {
    const line = (id: number, code: string) =>
      `<w:p><w:bookmarkStart w:id="${String(id)}" w:name="stella_dms_ref_${String(id)}"/><w:r><w:t xml:space="preserve">2025/9.v1  </w:t></w:r><w:hyperlink r:id="rId_stella_vcode"><w:r><w:t>stl:${code}</w:t></w:r></w:hyperlink><w:bookmarkEnd w:id="${String(id)}"/></w:p>`;
    const docx = await makeDocx({
      documentXml: `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body><w:sectPr><w:footerReference w:type="default" r:id="rId1"/></w:sectPr></w:body></w:document>`,
      docRels: `<Relationships xmlns="${RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="${R_NS}/footer" Target="footer1.xml"/></Relationships>`,
      footerXml: `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">${line(1, "abcdefghjk")}<w:p><w:r><w:t>Kept</w:t></w:r></w:p>${line(2, "mnpqrstuvw")}</w:ftr>`,
    });

    const footer = await partText(
      await injectStamp(docx, next.stamp, next.code, baseUrl),
      "word/footer1.xml",
    );

    expect(footer.match(/stl:\w+/gu)).toEqual([`stl:${next.code}`]);
    expect(footer).toContain("Kept");
  });

  test("a stamp line inside a text box leaves the paragraph around it", async () => {
    const docx = await makeDocx({
      footerXml: `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:p w:rsidR="outer"><w:r><w:txbxContent><w:p><w:bookmarkStart w:id="1" w:name="stella_dms_ref_1"/><w:r><w:t xml:space="preserve">2025/9.v1  </w:t></w:r><w:hyperlink r:id="rId_stella_vcode"><w:r><w:t>stl:abcdefghjk</w:t></w:r></w:hyperlink><w:bookmarkEnd w:id="1"/></w:p></w:txbxContent></w:r></w:p></w:ftr>`,
    });

    const footer = await partText(
      (await stripStamp(docx)) ?? panic("Nothing was stripped"),
      "word/footer1.xml",
    );

    expect(isWellFormedXml(footer)).toBe(true);
    expect(footer).toContain("outer");
    expect(footer).not.toMatch(/stl:|stella/u);
  });
});

// ── Content beside the stamp ────────────────────────────

const FIELD =
  '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>';
/** What a person puts in a footer beside the stamp. */
const PIECES = [
  '<w:r><w:t xml:space="preserve">Confidential </w:t></w:r>',
  '<w:r w:rsidR="00A1"><w:rPr><w:b/></w:rPr><w:t>5 &gt; 4 &amp; 3</w:t></w:r>',
  FIELD,
  '<w:r><w:drawing><pic r:embed="rId7"/></w:drawing></w:r>',
  "<w:r><w:tab/></w:r>",
  '<w:bookmarkStart w:id="77" w:name="theirs"/><w:bookmarkEnd w:id="77"/>',
  '<w:hyperlink r:id="rId8"><w:r><w:t>stl:mnpqrstuvw</w:t></w:r></w:hyperlink>',
  "<w:r><w:br/></w:r>",
] as const;
const pieces = fc
  .array(fc.constantFrom(...PIECES), { maxLength: 3 })
  .map((written) => written.join(""));
const block = fc.oneof(
  pieces.map((content) => `<w:p>${content}</w:p>`),
  pieces.map(
    (content) =>
      `<w:tbl><w:tr><w:tc><w:p>${content}</w:p></w:tc></w:tr></w:tbl>`,
  ),
  pieces.map(
    (content) =>
      `<w:sdt><w:sdtContent><w:p>${content}</w:p></w:sdtContent></w:sdt>`,
  ),
);
const blocks = fc
  .array(block, { maxLength: 3 })
  .map((written) => written.join(""));

const footerOf = (content: string): string =>
  `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">${content}</w:ftr>`;

type FooterDocxOptions = {
  content: string;
  /** The reference among the custom properties; none when an editor cut them. */
  named: string | null;
  linkId?: string;
};

const LINK_TARGET = "https://stella.legal/verify/abcdefghjk";

const footerDocx = async ({
  content,
  named,
  linkId = "rId_stella_vcode",
}: FooterDocxOptions): Promise<ArrayBuffer> =>
  await makeDocx({
    documentXml: `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body><w:sectPr><w:footerReference w:type="default" r:id="rId1"/></w:sectPr></w:body></w:document>`,
    docRels: `<Relationships xmlns="${RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="${R_NS}/footer" Target="footer1.xml"/></Relationships>`,
    footerXml: footerOf(content),
    footerRels: `<Relationships xmlns="${RELATIONSHIPS_NS}"><Relationship Id="rId7" Type="${R_NS}/image" Target="media/image1.png"/><Relationship Id="rId8" Type="${R_NS}/hyperlink" Target="https://example.com/"/><Relationship Id="${linkId}" Type="${R_NS}/hyperlink" Target="${LINK_TARGET}"/></Relationships>`,
    ...(named === null
      ? {}
      : {
          customXml: `<Properties xmlns="${PROPERTIES_NS}" xmlns:vt="${VARIANT_NS}"><property pid="2" name="stella-ref"><vt:lpwstr>${escaped(named)}</vt:lpwstr></property></Properties>`,
        }),
  });

const strippedFooterOf = async (docx: ArrayBuffer): Promise<string> =>
  await partText(
    (await stripStamp(docx)) ?? panic("Nothing was stripped"),
    "word/footer1.xml",
  );

type StampLineOptions = {
  reference: string;
  /** Between the bookmarks, on either side of the line. */
  before?: string;
  after?: string;
  linkId?: string;
  /** Runs an editor split the line into. */
  split?: number;
  /** What it left between the reference and the code. */
  gap?: string;
};

const TAB = "<w:r><w:tab/></w:r>";

const NEW_PARAGRAPH = "</w:p><w:p>";
/** What ends a line a person typed; nothing when none was typed. */
const LINE_ENDS = [
  null,
  "<w:r><w:br/></w:r>",
  "<w:r><w:cr/></w:r>",
  NEW_PARAGRAPH,
] as const;
const TYPED = "<w:r><w:t>Confidential</w:t></w:r>";

const stampLine = ({
  reference: written,
  before = "",
  after = "",
  linkId = "rId_stella_vcode",
  split = 0,
  gap = "  ",
}: StampLineOptions): string => {
  const line = gap === TAB ? written : `${written}${gap}`;
  const runs = [line.slice(0, split), line.slice(split)]
    .filter((text) => text !== "")
    .map(
      (text) =>
        `<w:r><w:rPr><w:sz w:val="14"/></w:rPr><w:t xml:space="preserve">${escaped(text)}</w:t></w:r>`,
    );
  return `<w:bookmarkStart w:id="4" w:name="stella_dms_ref_4"/>${before}${runs.join("")}${gap === TAB ? TAB : ""}<w:hyperlink r:id="${linkId}"><w:r><w:t>stl:abc</w:t></w:r><w:proofErr/><w:r><w:t>defghjk</w:t></w:r></w:hyperlink>${after}<w:bookmarkEnd w:id="4"/>`;
};

const PLACES = {
  paragraph: (content: string) => `<w:p>${content}</w:p>`,
  cell: (content: string) =>
    `<w:tbl><w:tr><w:tc><w:p>${content}</w:p></w:tc></w:tr></w:tbl><w:p/>`,
  "text box": (content: string) =>
    `<w:p><w:r><w:txbxContent><w:p>${content}</w:p></w:txbxContent></w:r></w:p>`,
  "content control": (content: string) =>
    `<w:sdt><w:sdtContent><w:p>${content}</w:p></w:sdtContent></w:sdt>`,
} as const;
const PLACE_NAMES = [
  "paragraph",
  "cell",
  "text box",
  "content control",
] as const;

describe("content beside the stamp", () => {
  const next = { stamp: "2026/002 & more.v2", code: "kx8mq2n4p3" };
  const inject = async (docx: ArrayBuffer): Promise<ArrayBuffer> =>
    await injectStamp(docx, next.stamp, next.code, "https://stella.legal");

  test("a footer is the same again once its stamp is taken out", async () => {
    await assertProperty(
      "a footer is the same again once its stamp is taken out",
      fc.property(
        blocks,
        fc.integer({ min: 1, max: 3 }),
        async (content, times) => {
          let docx = await footerDocx({ content, named: null });
          for (let time = 0; time < times; time += 1) {
            docx = await inject(docx);
          }
          const isParagraphNeeded =
            content === "" || content.endsWith("</w:tbl>");
          const stripped =
            (await stripStamp(docx)) ?? panic("Nothing was stripped");
          expect(await partText(stripped, "word/footer1.xml")).toBe(
            footerOf(`${content}${isParagraphNeeded ? "<w:p/>" : ""}`),
          );
          expect(await stripStamp(stripped)).toBeNull();
        },
      ),
      { numRuns: 150 },
    );
  });

  test("everything around a stamp stays where it was", async () => {
    await assertProperty(
      "everything around a stamp stays where it was",
      fc.property(
        fc.record({
          ahead: blocks,
          behind: blocks,
          place: fc.constantFrom(...PLACE_NAMES),
          outside: fc.tuple(pieces, pieces),
          inside: fc.tuple(pieces, pieces),
          lineEnds: fc.tuple(
            fc.constantFrom(...LINE_ENDS),
            fc.constantFrom(...LINE_ENDS),
          ),
          reference: fc.constantFrom("2026/001/015.v3", "Smith & Co/001.v12"),
          split: fc.nat({ max: 12 }),
          linkId: fc.constantFrom("rId_stella_vcode", "rId3"),
          gap: fc.constantFrom("  ", " ", "\t", TAB),
          isNamed: fc.boolean(),
        }),
        async ({
          ahead,
          behind,
          place,
          outside,
          inside,
          lineEnds: [endBefore, endAfter],
          reference: written,
          split,
          linkId,
          gap,
          isNamed: isNameKept,
        }) => {
          // Without its name a line is told by its form alone, so words
          // beside it in its line and a space in it need the name.
          const isNamed =
            isNameKept ||
            (inside[0] !== "" && endBefore === null) ||
            /\s/u.test(written);
          const before = `${inside[0]}${endBefore === null ? "" : `${TYPED}${endBefore}`}`;
          const after = `${endAfter === null ? "" : `${endAfter}${TYPED}`}${inside[1]}`;
          const contentWith = (line: string) =>
            `${ahead}${PLACES[place](`${outside[0]}${line}${outside[1]}`)}${behind}`;
          const docx = await footerDocx({
            content: contentWith(
              stampLine({
                reference: written,
                before,
                after,
                linkId,
                split,
                gap,
              }),
            ),
            named: isNamed ? written : null,
            linkId,
          });
          const head = `${outside[0]}${before}`;
          const tail = `${after}${outside[1]}`;
          const isLineAlone =
            place === "paragraph" &&
            (head === "" || head.endsWith(NEW_PARAGRAPH)) &&
            (tail === "" || tail.startsWith(NEW_PARAGRAPH));
          const above =
            head === ""
              ? ahead
              : `${ahead}<w:p>${head.slice(0, -NEW_PARAGRAPH.length)}</w:p>`;
          const below =
            tail === ""
              ? behind
              : `<w:p>${tail.slice(NEW_PARAGRAPH.length)}</w:p>${behind}`;
          const isParagraphNeeded =
            isLineAlone &&
            (`${above}${below}` === "" ||
              `${above}${below}`.endsWith("</w:tbl>"));
          const kept = isLineAlone
            ? `${above}${isParagraphNeeded ? "<w:p/>" : ""}${below}`
            : contentWith(`${before}${after}`);

          const stripped =
            (await stripStamp(docx)) ?? panic("Nothing was stripped");
          expect(await partText(stripped, "word/footer1.xml")).toBe(
            footerOf(kept),
          );
          expect(await stripStamp(stripped)).toBeNull();
          expect(
            relationshipsOf(
              await readZipFile(stripped, "word/_rels/footer1.xml.rels"),
            ).map(([id]) => id),
          ).toEqual(["rId7", "rId8"]);

          const restamped = await inject(docx);
          expect(await strippedFooterOf(restamped)).toBe(
            footerOf(
              isLineAlone || !kept.endsWith("</w:tbl>")
                ? kept
                : `${kept}<w:p/>`,
            ),
          );
          const restampedFooter = await partText(restamped, "word/footer1.xml");
          expect(restampedFooter).not.toContain("abcdefghjk");
          expect(restampedFooter.split(`stl:${next.code}`)).toHaveLength(2);
        },
      ),
      { numRuns: 300 },
    );
  });

  test.each([
    ["text", '<w:r><w:t xml:space="preserve">Confidential </w:t></w:r>'],
    ["a page number", FIELD],
    ["a picture", '<w:r><w:drawing><pic r:embed="rId7"/></w:drawing></w:r>'],
    ["a tab", "<w:r><w:tab/></w:r>"],
  ])("%s in the paragraph of a stamp stays", async (_kind, piece) => {
    const line = stampLine({ reference: "2026/001/015.v3" });
    for (const named of ["2026/001/015.v3", null]) {
      for (const content of [`${piece}${line}`, `${line}${piece}`]) {
        expect(
          await strippedFooterOf(
            await footerDocx({ content: `<w:p>${content}</w:p>`, named }),
          ),
        ).toBe(footerOf(`<w:p>${piece}</w:p>`));
      }
    }
  });

  test("a word typed into the line stays, whether or not the file names its reference", async () => {
    const content = `<w:p>${stampLine({ reference: "Draft 2026/001/015.v3" })}</w:p>`;
    const textOf = async (named: string | null) =>
      slimdom.parseXmlDocument(
        await strippedFooterOf(await footerDocx({ content, named })),
      ).documentElement?.textContent;

    expect(await textOf("2026/001/015.v3")).toBe("Draft ");
    expect(await textOf(null)).toBe("Draft 2026/001/015.v3  ");
  });

  test.each([
    ["a field's text", `${FIELD}<w:r><w:t>1</w:t></w:r>`],
    ["a word", '<w:r><w:t xml:space="preserve">Draft </w:t></w:r>'],
  ])(
    "%s before a line stays when the file names no reference",
    async (_kind, before) => {
      const footer = await strippedFooterOf(
        await footerDocx({
          content: `<w:p>${stampLine({ reference: "2026/001/015.v3", before, split: 5 })}</w:p>`,
          named: null,
        }),
      );
      expect(footer).toContain(before);
      expect(footer).not.toMatch(/stl:|stella/u);
    },
  );

  test("a footer is found again wherever its relationship points", async () => {
    await assertProperty(
      "a footer is found again wherever its relationship points",
      fc.property(
        fc.constantFrom(
          { target: "footer1.xml", path: "word/footer1.xml" },
          { target: "ftr_default.xml", path: "word/ftr_default.xml" },
          { target: "parts/f.xml", path: "word/parts/f.xml" },
          { target: "./footer2.xml", path: "word/footer2.xml" },
          { target: "../other/footer1.xml", path: "other/footer1.xml" },
          { target: "/footer.xml", path: "footer.xml" },
          { target: "word/footer9.xml", path: "word/footer9.xml" },
        ),
        blocks,
        fc.boolean(),
        async ({ target, path }, content, isNamed) => {
          const kept = `${content}<w:p/>`;
          let docx = await inject(
            await makeDocx({
              documentXml: `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body><w:sectPr><w:footerReference w:type="default" r:id="rId1"/></w:sectPr></w:body></w:document>`,
              docRels: `<Relationships xmlns="${RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="${R_NS}/footer" Target="${target}"/></Relationships>`,
              additionalFiles: { [path]: footerOf(kept) },
            }),
          );
          const folder = path.slice(0, path.lastIndexOf("/") + 1);
          expect(
            relationshipsOf(
              await readZipFile(
                docx,
                `${folder}_rels/${path.slice(folder.length)}.rels`,
              ),
            ).map(([id]) => id),
          ).toEqual(["rId_stella_vcode"]);
          if (!isNamed) {
            const zip = await ZipArchive.read(docx);
            zip.delete("docProps/custom.xml");
            docx = await zip.generate().then(({ buffer }) => buffer);
          }
          expect((await extractStamp(docx)).verificationCode).toBe(next.code);
          const stripped =
            (await stripStamp(docx)) ?? panic("Nothing was stripped");
          if (isNamed) {
            expect(await partText(stripped, path)).toBe(footerOf(kept));
          }
          expect(await extractStamp(stripped)).toEqual({
            stamp: null,
            verificationCode: null,
          });
          expect(await stripStamp(stripped)).toBeNull();
        },
      ),
      { numRuns: 100 },
    );
  });

  test("a footer no section shows keeps no earlier stamp", async () => {
    const docx = await makeDocx({
      documentXml: `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body><w:sectPr><w:footerReference w:type="default" r:id="rId2"/></w:sectPr></w:body></w:document>`,
      docRels: `<Relationships xmlns="${RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="${R_NS}/footer" Target="footer1.xml"/><Relationship Id="rId2" Type="${R_NS}/footer" Target="footer2.xml"/></Relationships>`,
      additionalFiles: {
        "word/footer1.xml": footerOf(
          `<w:p>${stampLine({ reference: "2025/9.v1" })}</w:p>`,
        ),
        "word/footer2.xml": footerOf("<w:p/>"),
      },
    });
    const stamped = await inject(docx);

    expect(await partText(stamped, "word/footer1.xml")).toBe(
      footerOf("<w:p/>"),
    );
    expect(await partText(stamped, "word/footer2.xml")).toContain(next.code);
  });

  test("a new footer takes the place of one the package does not hold", async () => {
    const stamped = await inject(
      await makeDocx({
        documentXml: `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body><w:sectPr><w:footerReference w:type="first" r:id="rId2"/><w:footerReference w:type="default" r:id="rId1"/></w:sectPr></w:body></w:document>`,
        docRels: `<Relationships xmlns="${RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="${R_NS}/footer" Target="gone.xml"/></Relationships>`,
      }),
    );
    expect(
      (await partText(stamped, "word/document.xml")).match(
        /<w:footerReference[^>]*w:type="\w+"/gu,
      ),
    ).toEqual([
      '<w:footerReference w:type="default"',
      '<w:footerReference w:type="first"',
    ]);
  });

  test("another bookmark with the number of a stamp keeps its end", async () => {
    const own =
      '<w:p><w:bookmarkStart w:id="4" w:name="theirs"/><w:r><w:t>Kept</w:t></w:r><w:bookmarkEnd w:id="4"/></w:p>';
    expect(
      await strippedFooterOf(
        await footerDocx({
          content: `<w:p><w:bookmarkStart w:id="4" w:name="stella_dms_ref"/><w:r><w:t>Page</w:t></w:r></w:p>${own}`,
          named: null,
        }),
      ),
    ).toBe(footerOf(`<w:p><w:r><w:t>Page</w:t></w:r></w:p>${own}`));
  });

  test("a link that does not read the code it opens is a person's", async () => {
    const link =
      '<w:hyperlink r:id="rId3"><w:r><w:t>See the other one</w:t></w:r></w:hyperlink>';
    const stripped =
      (await stripStamp(
        await footerDocx({
          content: `<w:p><w:bookmarkStart w:id="4" w:name="stella_dms_ref"/>${link}<w:bookmarkEnd w:id="4"/></w:p>`,
          named: null,
          linkId: "rId3",
        }),
      )) ?? panic("Nothing was stripped");
    expect(await partText(stripped, "word/footer1.xml")).toBe(
      footerOf(`<w:p>${link}</w:p>`),
    );
    expect(await partText(stripped, "word/_rels/footer1.xml.rels")).toContain(
      LINK_TARGET,
    );
  });

  test("the space a kept word ends with is written to be shown", async () => {
    const content = `<w:p>${stampLine({ reference: "Draft 2026/001/015.v3" })}</w:p>`;
    const footer = await strippedFooterOf(
      await footerDocx({
        content: content.replace('xml:space="preserve"', 'xml:space="default"'),
        named: "2026/001/015.v3",
      }),
    );
    expect(footer).toContain('<w:t xml:space="preserve">Draft </w:t>');
  });

  test("property values have their own namespace whatever the file calls vt", async () => {
    const stamped = await inject(
      await makeDocx({
        customXml: `<Properties xmlns="${PROPERTIES_NS}" xmlns:vt="urn:other"/>`,
      }),
    );
    expect(
      propertiesOf(await partText(stamped, "docProps/custom.xml")),
    ).toEqual([
      ["stella-ref", next.stamp],
      ["stella-code", next.code],
    ]);
  });

  /** The characters asked to be compared while `run` looks for references. */
  const comparedCharacters = async (
    run: () => Promise<unknown>,
  ): Promise<number> => {
    let compared = 0;
    const spies = (["startsWith", "endsWith"] as const).map((name) => {
      const original = String.prototype[name];
      return spyOn(String.prototype, name).mockImplementation(function (
        this: string,
        sought: string,
        position?: number,
      ) {
        compared += sought.length;
        return Reflect.apply(original, this, [sought, position]);
      });
    });
    await run();
    for (const spy of spies) {
      spy.mockRestore();
    }
    return compared;
  };

  test.each([
    ["the longest a version carries", 128],
    ["one no version carries", 50_000],
  ])(
    "each code of a line is compared with a reference once: %s",
    async (_kind, length) => {
      const written = `${"stl:abcdefghjk".repeat(length)}x`.slice(-length);
      const docx = async (codes: number) =>
        await footerDocx({
          content: `<w:p><w:bookmarkStart w:id="4" w:name="stella_dms_ref"/><w:r><w:t>${"stl:abcdefghjk".repeat(codes)}</w:t></w:r><w:bookmarkEnd w:id="4"/></w:p>`,
          named: written,
        });
      const [few, many] = [await docx(500), await docx(1000)];

      const added =
        (await comparedCharacters(async () => await stripStamp(many))) -
        (await comparedCharacters(async () => await stripStamp(few)));
      expect(added).toBeLessThanOrEqual(500 * 2 * 128);
    },
  );

  test("lines whose reference reads like a code are taken out once", async () => {
    const written = "stl:abcdefghjk";
    const content = (codes: number) =>
      `<w:p><w:bookmarkStart w:id="4" w:name="stella_dms_ref"/>${`<w:r><w:t>${written}</w:t></w:r>`.repeat(codes)}<w:bookmarkEnd w:id="4"/></w:p>`;
    const leftOf = async (codes: number) =>
      slimdom.parseXmlDocument(
        await strippedFooterOf(
          await footerDocx({ content: content(codes), named: written }),
        ),
      ).documentElement?.textContent;

    expect(await leftOf(2)).toBe("");
    expect(await leftOf(3)).toBe(written);
    expect(await leftOf(4)).toBe("");
  });

  test("a text box before a line stays when the file names no reference", async () => {
    const before =
      "<w:r><w:txbxContent><w:p><w:r><w:t>Confidential</w:t></w:r></w:p></w:txbxContent></w:r>";
    expect(
      await strippedFooterOf(
        await footerDocx({
          content: `<w:p>${stampLine({ reference: "2026/001/015.v3", before })}</w:p>`,
          named: null,
        }),
      ),
    ).toBe(footerOf(`<w:p>${before}</w:p>`));
  });

  test.each([
    ["a picture", "<w:drawing/>"],
    ["a hyphen", "<w:noBreakHyphen/>"],
  ])(
    "a word with %s stays when the file names no reference",
    async (_kind, content) => {
      const before = `<w:r><w:t>Confidential</w:t>${content}</w:r>`;
      const footer = await strippedFooterOf(
        await footerDocx({
          content: `<w:p>${stampLine({ reference: "2026/001/015.v3", before })}</w:p>`,
          named: null,
        }),
      );
      expect(footer).toContain(before);
      expect(footer).not.toMatch(/stl:|stella/u);
    },
  );

  test("the reference is read from its own line", async () => {
    const docx = await footerDocx({
      content: `<w:p>${stampLine({ reference: "2026/001/015.v3", before: `${TYPED}${NEW_PARAGRAPH}` })}</w:p>`,
      named: null,
    });
    expect(await extractStamp(docx)).toEqual({
      stamp: "2026/001/015.v3",
      verificationCode: "abcdefghjk",
    });
  });

  test("the footers of a file share one size limit", async () => {
    const share = Math.floor(LIMITS.docxStampFootersMaxBytes / 3);
    const numbers = ["1", "2", "3", "4"];
    const withFooters = async (line: string) =>
      await makeDocx({
        documentXml: `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body><w:sectPr>${numbers.map((number) => `<w:footerReference w:type="default" r:id="rId${number}"/>`).join("")}</w:sectPr></w:body></w:document>`,
        docRels: `<Relationships xmlns="${RELATIONSHIPS_NS}">${numbers.map((number) => `<Relationship Id="rId${number}" Type="${R_NS}/footer" Target="footer${number}.xml"/>`).join("")}</Relationships>`,
        additionalFiles: Object.fromEntries(
          numbers.map((number) => [
            `word/footer${number}.xml`,
            footerOf(`<w:p>${line}</w:p>${" ".repeat(share - 2000)}`),
          ]),
        ),
      });

    expect(await rejectionOf(inject(await withFooters("")))).toMatchObject({
      _tag: "DocxStampError",
      reason: "part-too-large",
    });
    const stripped =
      (await stripStamp(
        await withFooters(stampLine({ reference: "2026/001/015.v3" })),
      )) ?? panic("Nothing was stripped");
    const left = await Promise.all(
      numbers.map(async (number) =>
        (await partText(stripped, `word/footer${number}.xml`)).includes(
          "stella_dms_ref",
        ),
      ),
    );
    expect(left).toEqual([false, false, false, true]);
  });

  test("the paragraph of a cell stays when it held only the stamp", async () => {
    const line = stampLine({ reference: "2026/001/015.v3" });
    expect(
      await strippedFooterOf(
        await footerDocx({ content: PLACES.cell(line), named: null }),
      ),
    ).toBe(footerOf(PLACES.cell("")));
  });

  test("a bookmark around the paragraph of a stamp is read, replaced and removed", async () => {
    const [start, end] = [
      '<w:bookmarkStart w:id="4" w:name="stella_dms_ref_4"/>',
      '<w:bookmarkEnd w:id="4"/>',
    ];
    const line = stampLine({ reference: "2026/001/015.v3" })
      .replace(start, "")
      .replace(end, "");
    const docx = await footerDocx({
      content: `<w:p><w:r><w:t>Page</w:t></w:r></w:p>${start}<w:p>${line}</w:p>${end}`,
      named: null,
    });

    expect(await extractStamp(docx)).toEqual({
      stamp: "2026/001/015.v3",
      verificationCode: "abcdefghjk",
    });
    const kept = footerOf("<w:p><w:r><w:t>Page</w:t></w:r></w:p>");
    expect(await strippedFooterOf(docx)).toBe(kept);
    expect(await strippedFooterOf(await inject(docx))).toBe(kept);
  });

  test("a picture keeps the link it shares with the stamp", async () => {
    const picture =
      '<w:r><w:drawing><hlinkClick r:id="rId3"/></w:drawing></w:r>';
    const docx = await footerDocx({
      content: `<w:p>${picture}</w:p><w:p>${stampLine({ reference: "2026/001/015.v3", linkId: "rId3" })}</w:p>`,
      named: null,
      linkId: "rId3",
    });
    for (const result of [await stripStamp(docx), await inject(docx)]) {
      expect(
        relationshipsOf(
          await readZipFile(
            result ?? panic("Nothing was stripped"),
            "word/_rels/footer1.xml.rels",
          ),
        ),
      ).toContainEqual(["rId3", `${R_NS}/hyperlink`, LINK_TARGET]);
    }
  });

  test("the bookmark of a stamp has a number no other part uses", async () => {
    const docx = await makeDocx({
      documentXml: `<w:document xmlns:w="${W_NS}"><w:body><w:p><w:bookmarkStart w:id='0' w:name="a"/><w:bookmarkEnd w:id="0"/><w:bookmarkStart w:id="1234567890123456789012" w:name="b"/></w:p></w:body></w:document>`,
      additionalFiles: {
        "word/header1.xml": `<w:hdr xmlns:w="${W_NS}"><w:bookmarkStart w:id="1" w:name="c"/></w:hdr>`,
        "word/footnotes.xml": `<x:footnotes xmlns:x="${W_NS}"><x:bookmarkStart x:id = "2" x:name="d"/></x:footnotes>`,
      },
    });

    expect(await partText(await inject(docx), "word/footer1.xml")).toContain(
      'w:name="stella_dms_ref_3"',
    );
  });

  test("a footer above the size limit is refused, and passed over when read", async () => {
    const docx = await footerDocx({
      content: `<w:p>${stampLine({ reference: "2026/001/015.v3" })}</w:p>${" ".repeat(LIMITS.docxStampPackagePartMaxBytes)}`,
      named: null,
    });

    expect(await rejectionOf(inject(docx))).toMatchObject({
      _tag: "DocxStampError",
      reason: "part-too-large",
    });
    expect(await stripStamp(docx)).toBeNull();
  });
});

describe("parts that cannot be read", () => {
  let logs: RecordingLogger;

  beforeEach(() => {
    logs = installRecordingLogger();
  });
  afterEach(() => {
    logs.restore();
  });

  const skippedParts = () =>
    logs.records.map(({ message, severityText, attributes }) => ({
      message,
      severityText,
      operation: attributes?.["operation"],
      reason: attributes?.["phase"],
      parts: attributes?.["measure.skippedParts"],
    }));
  const STAMPED_PROPERTIES = `<Properties xmlns="${PROPERTIES_NS}" xmlns:vt="${VARIANT_NS}"><property pid="2" name="stella-ref"><vt:lpwstr>2026/001/015.v3</vt:lpwstr></property><property pid="3" name="stella-code"><vt:lpwstr>kx8mq2n4p3</vt:lpwstr></property></Properties>`;

  const relationships = (length: number): string =>
    `<Relationships xmlns="${RELATIONSHIPS_NS}">${" ".repeat(length)}</Relationships>`;

  test("a list above the size limit is refused before it is read", async () => {
    const limit = LIMITS.docxStampPackagePartMaxBytes;
    // The stamp adds a relationship, and the list has to stay readable.
    const atLimit = relationships(limit - relationships(0).length);
    const withRoom = relationships(limit - 1000);
    const inject = async (docRels: string) =>
      await injectStamp(
        await makeDocx({ docRels }),
        "2026/1.v1",
        "kx8mq2n4p3",
        "https://stella.legal",
      );

    expect((await inject(withRoom)).byteLength).toBeGreaterThan(0);
    expect(await rejectionOf(inject(atLimit))).toMatchObject({
      _tag: "DocxStampError",
      reason: "part-too-large",
    });
    expect(await rejectionOf(inject(`${atLimit} `))).toMatchObject({
      _tag: "DocxStampError",
      reason: "part-too-large",
    });
  });

  test("custom properties above the size limit carry no reference", async () => {
    const docx = await makeDocx({
      customXml: `<Properties xmlns="${PROPERTIES_NS}" xmlns:vt="${VARIANT_NS}">${" ".repeat(LIMITS.docxStampPackagePartMaxBytes)}<property name="stella-code"><vt:lpwstr>kx8mq2n4p3</vt:lpwstr></property></Properties>`,
    });

    expect(await extractStamp(docx)).toEqual({
      stamp: null,
      verificationCode: null,
    });
    expect(await stripStamp(docx)).toBeNull();
    expect(skippedParts()).toEqual(
      ["extract", "strip"].map((operation) => ({
        message: "files.document_reference_parts_skipped",
        severityText: "WARN",
        operation,
        reason: "part-too-large",
        parts: 1,
      })),
    );
  });

  test("parts passed over are counted, and nothing of the file is told", async () => {
    const docx = await makeDocx({
      customXml: STAMPED_PROPERTIES,
      additionalFiles: Object.fromEntries(
        ["1", "2"].map((number) => [
          `word/footer${number}.xml`,
          `<w:ftr xmlns:w="${W_NS}"><w:p>Private words<w:bookmarkStart w:id="1" w:name="stella_dms_ref_1"/></w:ftr>`,
        ]),
      ),
    });

    const stripped = (await stripStamp(docx)) ?? panic("Nothing was stripped");

    expect(await readZipFile(stripped, "docProps/custom.xml")).toBeNull();
    expect(skippedParts()).toEqual([
      {
        message: "files.document_reference_parts_skipped",
        severityText: "WARN",
        operation: "strip",
        reason: "unreadable-part",
        parts: 2,
      },
    ]);
    expect(JSON.stringify(logs.records)).not.toMatch(
      /Private|2026\/001|kx8mq2n4p3/u,
    );
  });

  test("footers that are only looked through have a limit of their own", async () => {
    const size = 3 * 1024 * 1024;
    const fitting = Math.floor(LIMITS.docxStampSearchedPartsMaxBytes / size);
    // Ahead of the stamp, more than the limit of the footers that are parsed.
    const ahead = 2;
    expect(ahead * size).toBeGreaterThan(LIMITS.docxStampFootersMaxBytes);
    const plain = footerOf(" ".repeat(size - footerOf("").length));
    const stamped = footerOf(
      `<w:p>${stampLine({ reference: "2026/001/015.v3" })}</w:p>`,
    );
    const past = 4;
    const docx = await makeDocx({
      additionalFiles: Object.fromEntries(
        Array.from({ length: fitting + past + 1 }, (_, index) => [
          `word/footer${String(index)}.xml`,
          index === ahead ? stamped : plain,
        ]),
      ),
    });

    let opened = 0;
    const decode = TextDecoder.prototype.decode;
    const spy = spyOn(TextDecoder.prototype, "decode").mockImplementation(
      function (this: TextDecoder, input, options) {
        opened += input?.byteLength === size ? 1 : 0;
        return Reflect.apply(decode, this, [input, options]);
      },
    );
    let stripped: ArrayBuffer | null;
    try {
      stripped = await stripStamp(docx);
    } finally {
      spy.mockRestore();
    }

    expect(opened).toBe(fitting);
    expect(
      await partText(
        stripped ?? panic("Nothing was stripped"),
        `word/footer${String(ahead)}.xml`,
      ),
    ).not.toContain("stella");
    expect(skippedParts()).toEqual([
      {
        message: "files.document_reference_parts_skipped",
        severityText: "WARN",
        operation: "strip",
        reason: "part-too-large",
        parts: past,
      },
    ]);
  });

  test("properties whose declarations cannot be read lose only the reference", async () => {
    const docx = await makeDocx({
      contentTypes: CONTENT_TYPES_XML.replace(
        "</Types>",
        '<Override PartName="/docProps/custom.xml" ContentType="x"/></Types>',
      ),
      customXml: STAMPED_PROPERTIES,
      additionalFiles: { "_rels/.rels": "<Relationships>" },
    });

    const stripped = (await stripStamp(docx)) ?? panic("Nothing was stripped");

    expect(await extractStamp(stripped)).toEqual({
      stamp: null,
      verificationCode: null,
    });
    // Declared as before, so the part has to be there.
    expect(await partText(stripped, "[Content_Types].xml")).toContain(
      "custom.xml",
    );
    expect(
      propertiesOf(await partText(stripped, "docProps/custom.xml")),
    ).toEqual([]);
    expect(skippedParts()).toEqual([
      {
        message: "files.document_reference_parts_skipped",
        severityText: "WARN",
        operation: "strip",
        reason: "unreadable-part",
        parts: 1,
      },
    ]);
  });

  const footer = (content: string): Parameters<typeof makeDocx>[0] => ({
    documentXml: `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body><w:sectPr><w:footerReference w:type="default" r:id="rId1"/></w:sectPr></w:body></w:document>`,
    docRels: `<Relationships xmlns="${RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="${R_NS}/footer" Target="footer1.xml"/></Relationships>`,
    footerXml: content,
  });
  const nested = (depth: number) =>
    `<w:ftr xmlns:w="${W_NS}">${"<w:p>".repeat(depth)}${"</w:p>".repeat(depth)}</w:ftr>`;

  const UNREADABLE_PARTS: [string, Parameters<typeof makeDocx>[0]][] = [
    ["docProps/custom.xml", { customXml: "<Properties><property>" }],
    ["word/_rels/document.xml.rels", { docRels: "<Relationships>" }],
    ["word/document.xml", { documentXml: "<w:document><w:body>" }],
    ["[Content_Types].xml", { contentTypes: "<Types>" }],
    ["_rels/.rels", { additionalFiles: { "_rels/.rels": "<Relationships>" } }],
    ["word/footer1.xml", footer("<w:ftr><w:p></w:ftr>")],
    ["word/footer1.xml in no namespace", footer("<w:ftr/>")],
    ["word/footer1.xml in UTF-16", footer("\0<\0w\0:\0f\0t\0r\0/\0>")],
    ["word/footer1.xml nested 100 deep", footer(nested(100))],
  ];

  test.each(UNREADABLE_PARTS)(
    "%s that cannot be read is refused",
    async (_path, parts) => {
      expect(
        await rejectionOf(
          injectStamp(
            await makeDocx(parts),
            "2026/1.v1",
            "kx8mq2n4p3",
            "https://stella.legal",
          ),
        ),
      ).toMatchObject({ _tag: "DocxStampError", reason: "unreadable-part" });
    },
  );

  test("a footer keeps its byte-order mark and is read up to the depth limit", async () => {
    const stamped = await injectStamp(
      await makeDocx(footer(`\uFEFF${nested(98)}`)),
      "2026/1.v1",
      "kx8mq2n4p3",
      "https://stella.legal",
    );

    const text = await partText(stamped, "word/footer1.xml");
    expect(text.startsWith("\uFEFF<w:ftr")).toBe(true);
    expect(text).toContain("stl:kx8mq2n4p3");
  });

  test.each([
    ["[Content_Types].xml", CONTENT_TYPES_XML],
    ["_rels/.rels", relationships(0)],
  ])("%s above the size limit is refused", async (path, xml) => {
    const docx = await makeDocx({
      additionalFiles: {
        [path]: `${xml}${" ".repeat(LIMITS.docxStampPackagePartMaxBytes)}`,
      },
    });

    expect(
      await rejectionOf(
        injectStamp(docx, "2026/1.v1", "kx8mq2n4p3", "https://stella.legal"),
      ),
    ).toMatchObject({ _tag: "DocxStampError", reason: "part-too-large" });
  });
});
