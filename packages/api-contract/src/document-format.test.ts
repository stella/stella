import { describe, expect, test } from "bun:test";

import { DESKTOP_EDIT_FILE_TYPE_CONFIG } from "./desktop-edit-file-types";
import {
  documentFormat,
  documentFormatExtension,
  isSameFormatExtension,
  RECOGNISED_DOCUMENT_FORMATS,
  signatureFormatCandidate,
} from "./document-format";
import type { DocumentFormatKind } from "./document-format";
import {
  ASIC_E_FILE_FORMAT,
  LEGAL_FILE_FORMATS,
  legalFileFormatProfiles,
} from "./legal-file-formats";
import { EML_MIME_TYPE, MSG_MIME_TYPE } from "./mime-types";

const kindOf = (mimeType: string | null, fileName?: string) =>
  documentFormat(mimeType, fileName).kind;

describe("isSameFormatExtension", () => {
  test.each([
    [".jpg", ".JPEG", true],
    [".dwg", ".DWG", true],
    [".jpg", ".png", false],
    [".doc", ".docx", false],
    [".dwg", ".dxf", false],
    ["", ".pdf", false],
  ])("%p and %p: %p", (first, second, same) => {
    expect(isSameFormatExtension(first, second)).toBe(same);
    expect(isSameFormatExtension(second, first)).toBe(same);
  });
});

describe("documentFormatExtension", () => {
  test.each([
    ["application/pdf", ".pdf"],
    ["Application/PDF; version=1.7", ".pdf"],
    ["text/plain; charset=utf-8", ".txt"],
    ["image/jpeg", ".jpg"],
    ["application/zip", ""],
    ["application/x-zip-compressed", ""],
    ["application/xml", ""],
    ["text/xml", ""],
    ["application/octet-stream", ""],
    ["constructor", ""],
    ["", ""],
    [null, ""],
  ])("%s stands for %p", (mimeType, extension) => {
    expect(documentFormatExtension(mimeType)).toBe(extension);
  });

  test("an extension is read as the format whose media type gave it", () => {
    for (const { mimeTypes } of RECOGNISED_DOCUMENT_FORMATS) {
      for (const mimeType of mimeTypes) {
        const extension = documentFormatExtension(mimeType);
        if (extension !== "") {
          expect(documentFormat(null, `file${extension}`)).toEqual(
            documentFormat(mimeType),
          );
        }
      }
    }
  });
});

describe("documentFormat", () => {
  test.each([
    ["application/xml", "podanie.xzep", "xadesZep"],
    ["text/xml", "faktura.isdoc", "isdoc"],
    ["application/xml", "IT00000000001_00001.xml", "xml"],
    ["text/xml", "data", "xml"],
  ] as const)(
    "a generic XML type %s yields to the format %s names",
    (mimeType, fileName, kind) => {
      expect(documentFormat(mimeType, fileName).kind).toBe(kind);
    },
  );

  test.each([
    // Every ZIP-based format its name names keeps its own reader.
    ["application/zip", "smlouva-o-dilo.asice", "asicE"],
    ["application/zip", "rozhodnuti.asics", "asicS"],
    ["application/x-zip-compressed", "leping.bdoc", "asicE"],
    ["application/zip", "FV-2026-0042.isdocx", "isdocx"],
    ["application/zip", "podanie.zep", "zep"],
    ["application/zip", "dava.udf", "uyap"],
    ["application/zip", "fapiao.ofd", "ofd"],
    ["application/zip", "smlouva.docx", "word"],
    ["application/x-zip-compressed", "vykaz.xlsx", "excel"],
    ["application/zip", "kniha.epub", "epub"],
    ["application/zip", "podklady.pages", "pages"],
    // A plain archive, or one whose name names nothing, is an archive.
    ["application/zip", "spis-23-C-118-2026.zip", "zip"],
    ["application/x-zip-compressed", "spis", "zip"],
    [null, "prilohy.ZIP", "zip"],
  ] as const)("a ZIP type %s named %s is %s", (mimeType, fileName, kind) => {
    expect(documentFormat(mimeType, fileName).kind).toBe(kind);
  });

  test.each([
    ["application/mbox", "korespondence.mbox"],
    ["application/mbox", null],
    ["application/octet-stream", "Doručená pošta.mbox"],
    ["application/octet-stream", "spis.MBX"],
  ] as const)("a mailbox stored as %s named %s is an mbox", (type, name) => {
    expect(documentFormat(type, name)).toEqual({
      kind: "mbox",
      mark: "mbox",
      label: "MBOX",
    });
  });

  test.each([
    ["application/vnd.ms-outlook-pst", "korespondence.pst"],
    ["application/vnd.ms-outlook-pst", null],
    ["application/octet-stream", "Archiv 2023.PST"],
    ["application/octet-stream", "mailbox.ost"],
  ] as const)(
    "an Outlook mailbox stored as %s named %s is a PST",
    (type, name) => {
      expect(documentFormat(type, name)).toEqual({
        kind: "pst",
        mark: "pst",
        label: "PST",
      });
    },
  );

  test("uses the email mark for EML and Outlook MSG files", () => {
    expect(kindOf(EML_MIME_TYPE)).toBe("email");
    expect(kindOf(MSG_MIME_TYPE)).toBe("email");
    expect(kindOf("application/octet-stream", "thread.eml")).toBe("email");
    expect(kindOf("application/octet-stream", "thread.MSG")).toBe("email");
  });

  test("keeps document classes distinct", () => {
    expect(kindOf("application/pdf")).toBe("pdf");
    expect(kindOf(DESKTOP_EDIT_FILE_TYPE_CONFIG.docx.mimeType)).toBe("word");
    expect(kindOf(DESKTOP_EDIT_FILE_TYPE_CONFIG.pptx.mimeType)).toBe(
      "powerpoint",
    );
    expect(kindOf("application/vnd.ms-powerpoint")).toBe("powerpoint");
    expect(kindOf("text/plain")).toBe("text");
  });

  test("recovers formats from file names without a media type", () => {
    const files = [
      ["agreement.docx", "word"],
      ["legacy.doc", "word"],
      ["evidence.pdf", "pdf"],
      ["schedule.xlsx", "excel"],
      ["legacy.xls", "excel"],
      ["hearing.pptx", "powerpoint"],
      ["legacy.ppt", "powerpoint"],
      ["notes.rtf", "rtf"],
      ["filing.odt", "openDocumentText"],
      ["ledger.ods", "openDocumentSheet"],
      ["export.csv", "csv"],
      ["scan.PNG", "image"],
      ["message.eml", "email"],
      ["datová zpráva.ZFO", "dataBox"],
      ["contratto.pdf.P7M.P7M", "cades"],
      ["firma.p7s", "cadesDetached"],
      ["podanie.pdf.XADES", "xades"],
      ["release.sig", "file"],
      ["readme.md", "markdown"],
      ["notes.txt", "text"],
      ["archive.zip", "zip"],
      ["archive.7z", "file"],
    ] as const satisfies readonly (readonly [string, DocumentFormatKind])[];

    for (const [fileName, kind] of files) {
      expect(kindOf(null, fileName)).toBe(kind);
    }
  });

  test("names HEIC and HEIF photos and their sequences", () => {
    for (const [mimeType, fileName, label] of [
      ["image/heic", "IMG_0042.HEIC", "HEIC"],
      ["image/heic-sequence", "IMG_0043.heics", "HEIC"],
      ["image/heif", "photo.heif", "HEIF"],
      ["image/heif-sequence", "burst.heifs", "HEIF"],
      // Stored without a usable type, the extension names it.
      ["application/octet-stream", "IMG_0044.heic", "HEIC"],
      [null, "DSC0001.HIF", "HEIF"],
    ] as const) {
      expect(documentFormat(mimeType, fileName)).toEqual({
        kind: "image",
        mark: "image",
        label,
      });
    }
  });

  test("names recordings by media type or extension, and any audio type as audio", () => {
    expect(documentFormat("audio/mpeg", "hearing.mp3")).toEqual({
      kind: "audio",
      mark: "audio",
      label: "MP3",
    });
    expect(kindOf("application/octet-stream", "call.m4a")).toBe("audio");
    expect(kindOf(null, "memo.ogg")).toBe("audio");
    expect(kindOf("audio/x-wav", "witness")).toBe("audio");
    expect(documentFormat("audio/flac", "deposition.flac")).toEqual({
      kind: "audio",
      mark: "audio",
      label: "FLAC",
    });
  });

  test("names an unlisted image or text type by its family", () => {
    expect(documentFormat("image/avif", "picture.avif")).toEqual({
      kind: "image",
      mark: "image",
      label: "AVIF",
    });
    expect(kindOf("image/tiff")).toBe("image");
    expect(kindOf("text/html")).toBe("text");
    expect(kindOf("application/x-7z-compressed", "bundle")).toBe("file");
  });

  // text/csv also starts with text/, so it must win over the text fallback.
  test("separates CSV from workbooks and plain text", () => {
    expect(kindOf("text/csv")).toBe("csv");
    expect(kindOf(DESKTOP_EDIT_FILE_TYPE_CONFIG.xlsx.mimeType)).toBe("excel");
  });

  // Each mark names one format; no format borrows another's.
  test("gives RTF, ODT and ODS their own marks", () => {
    expect(kindOf("application/rtf")).toBe("rtf");
    expect(kindOf("application/vnd.oasis.opendocument.text")).toBe(
      "openDocumentText",
    );
    expect(kindOf("application/vnd.oasis.opendocument.spreadsheet")).toBe(
      "openDocumentSheet",
    );
    expect(kindOf("application/msword")).toBe("word");
    expect(kindOf("application/vnd.ms-excel")).toBe("excel");
  });

  test("classifies Markdown by media type or extension", () => {
    expect(kindOf("text/markdown")).toBe("markdown");
    expect(kindOf("text/markdown; charset=utf-8")).toBe("markdown");
    expect(kindOf("application/octet-stream", "notes.md")).toBe("markdown");
    // Plain text is the weakest hint: the name's extension wins over it.
    expect(kindOf("text/plain", "notes.md")).toBe("markdown");
    expect(kindOf("text/html")).toBe("text");
  });

  test("tags a format by its media type, else by its name's extension", () => {
    const labelOf = (mimeType: string | undefined, fileName?: string) =>
      documentFormat(mimeType, fileName).label;
    expect(labelOf("application/pdf; charset=binary")).toBe("PDF");
    expect(labelOf("Application/MSWord")).toBe("DOC");
    expect(labelOf(DESKTOP_EDIT_FILE_TYPE_CONFIG.docx.mimeType)).toBe("DOCX");
    expect(labelOf("application/octet-stream", "výpis.Xlsx")).toBe("XLSX");
    expect(labelOf("application/octet-stream", "data.json")).toBe("JSON");
    expect(labelOf(undefined, "bez přípony")).toBeUndefined();
    expect(labelOf("constructor", "a.pdf")).toBe("PDF");
    expect(labelOf("__proto__")).toBeUndefined();
  });

  test("tags and marks converted formats by any declared type or extension", () => {
    const formatOf = (mimeType: string | null, fileName?: string) =>
      documentFormat(mimeType, fileName);
    expect(formatOf("application/x-iwork-pages-sffpages")).toEqual({
      kind: "pages",
      mark: "pages",
      label: "PAGES",
    });
    expect(formatOf("application/vnd.apple.numbers")).toEqual({
      kind: "numbers",
      mark: "numbers",
      label: "NUMBERS",
    });
    expect(formatOf("application/vnd.wordperfect")).toEqual({
      kind: "wordPerfect",
      mark: "wordPerfect",
      label: "WPD",
    });
    expect(formatOf("application/octet-stream", "smlouva.wp5")).toEqual({
      kind: "wordPerfect",
      mark: "wordPerfect",
      label: "WPD",
    });
    expect(formatOf("application/octet-stream", "vestnik.mhtml")).toEqual({
      kind: "webArchive",
      mark: "webArchive",
      label: "MHT",
    });
    expect(formatOf("application/epub+zip")).toEqual({
      kind: "epub",
      mark: "epub",
      label: "EPUB",
    });
    expect(formatOf("application/vnd.ms-works", "dopis")).toEqual({
      kind: "works",
      mark: "works",
      label: "WPS",
    });
    // A name naming another converted format does not override the type.
    expect(formatOf("application/vnd.wordperfect", "dopis.pages").label).toBe(
      "WPD",
    );
  });

  test("gives no recognised format the unknown-file kind", () => {
    for (const format of RECOGNISED_DOCUMENT_FORMATS) {
      expect(format.kind).not.toBe("file");
      for (const mimeType of format.mimeTypes) {
        expect(documentFormat(mimeType).kind).not.toBe("file");
      }
      for (const extension of format.extensions) {
        expect(documentFormat(null, `a${extension}`).kind).not.toBe("file");
      }
    }
  });

  test("keeps a profile's tag and mark under its format's media type", () => {
    const asicE = ASIC_E_FILE_FORMAT.mimeType;
    expect(documentFormat(asicE, "smlouva.BDOC")).toEqual({
      kind: "asicE",
      mark: "bdoc",
      label: "BDOC",
    });
    expect(documentFormat(null, "smlouva.bdoc")).toEqual({
      kind: "asicE",
      mark: "bdoc",
      label: "BDOC",
    });
    expect(documentFormat(asicE, "contract.asice")).toEqual({
      kind: "asicE",
      mark: "asicE",
      label: "ASiC-E",
    });
    // Only a profile of the same family overrides the media type: a name
    // naming another family, or the same mark, leaves it as it was.
    expect(documentFormat(asicE, "contract.p7m").mark).toBe("asicE");
    expect(documentFormat("application/msword", "legacy.docx").label).toBe(
      "DOC",
    );
  });

  test("declares every profile's extensions on its format", () => {
    for (const format of LEGAL_FILE_FORMATS) {
      for (const profile of legalFileFormatProfiles(format)) {
        expect(format.extensions).toEqual(
          expect.arrayContaining([...profile.extensions]),
        );
        expect(profile.mark).not.toBe(format.kind);
      }
    }
  });
});

describe("signatureFormatCandidate", () => {
  test("names a signature reader only for names the bytes must settle", () => {
    const candidateOf = (mimeType: string | null, fileName: string) =>
      signatureFormatCandidate(mimeType, fileName)?.kind;
    expect(candidateOf(null, "contract.pdf.sig")).toBe("cadesDetached");
    expect(candidateOf("application/pgp-signature", "release.SIG")).toBe(
      "cadesDetached",
    );
    expect(candidateOf("text/xml", "podanie.xml")).toBe("xades");
    expect(candidateOf("application/xml", "export")).toBe("xades");
    expect(candidateOf("application/octet-stream", "podanie.XML")).toBe(
      "xades",
    );
  });

  test("leaves files recognised by name to their own reader", () => {
    expect(signatureFormatCandidate(null, "contract.pdf.p7s")).toBeUndefined();
    expect(signatureFormatCandidate(null, "podanie.xades")).toBeUndefined();
    expect(
      signatureFormatCandidate("application/pdf", "x.xml"),
    ).toBeUndefined();
    expect(signatureFormatCandidate(null, "notes.txt")).toBeUndefined();
  });
});
