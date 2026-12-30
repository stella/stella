import { panic } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import * as v from "valibot";

import { DATA_BOX_MESSAGE_MIME_TYPE } from "@stll/api-contract/data-box";
import {
  DOC_MIME_TYPE,
  OCTET_STREAM_MIME_TYPE,
  PDF_MIME_TYPE,
  PPTX_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { OFFICE_ARCHIVE_FORMATS } from "@stll/docx-utils/office-formats";
import { encodeText } from "@stll/mojibake/charsets";
import {
  markedPdf,
  PDF_MARKINGS,
  PdfFixture,
} from "@stll/pdf-engine/test-fixture";

import { PDF_PAGES_WORKER_MODE } from "@/api/lib/document-understanding/structure-protocol";
import { dataBoxDocumentText } from "@/api/lib/email/correspondence/data-box/document-text";
import { parseDataBoxDocument } from "@/api/lib/email/correspondence/data-box/zfo";
import { PDF_PAGE_TEXTS_MAX_CHARS } from "@/api/lib/files/pdf-worker-protocol";
import { LIMITS } from "@/api/lib/limits";
import { spawnWorker } from "@/api/lib/subprocess";
import { receiptXml, sealContent, zfoFile } from "@/api/tests/fixtures/zfo";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import {
  extractFileText,
  extractFileTextResult,
  readShownPdfPageTextsResult,
  resolveExtractionMimeType,
} from "./extract-content";
import { canExtractMimeType } from "./extractable-mime-types";

const toArrayBuffer = (value: string): ArrayBuffer => {
  const encoded = new TextEncoder().encode(value);
  const buffer = new ArrayBuffer(encoded.byteLength);
  new Uint8Array(buffer).set(encoded);
  return buffer;
};

const readFixture = async (fileName: string): Promise<ArrayBuffer> =>
  await Bun.file(`${import.meta.dir}/__fixtures__/${fileName}`).arrayBuffer();

describe("resolveExtractionMimeType", () => {
  test.each(
    Object.entries(OFFICE_ARCHIVE_FORMATS).filter(([, format]) =>
      canExtractMimeType(format.mimeType),
    ),
  )("recovers the canonical office format %s", (extension, format) => {
    expect(
      resolveExtractionMimeType({
        fileName: `fixture.${extension.toUpperCase()}`,
        mimeType: "application/octet-stream",
      }),
    ).toBe(format.mimeType);
  });
  test("recovers email MIME types from generic stored files", () => {
    expect(
      resolveExtractionMimeType({
        fileName: "thread.eml",
        mimeType: "application/octet-stream",
      }),
    ).toBe("message/rfc822");
    expect(
      resolveExtractionMimeType({
        fileName: "mail.msg",
        mimeType: "application/octet-stream",
      }),
    ).toBe("application/vnd.ms-outlook");
  });

  test("recovers the data-box message MIME type from a generic stored file", () => {
    expect(
      resolveExtractionMimeType({
        fileName: "zprava.ZFO",
        mimeType: "application/octet-stream",
      }),
    ).toBe(DATA_BOX_MESSAGE_MIME_TYPE);
  });

  test("recovers direct text MIME types from generic stored files", () => {
    expect(
      resolveExtractionMimeType({
        fileName: "notes.md",
        mimeType: "application/octet-stream",
      }),
    ).toBe("text/markdown");
    expect(
      resolveExtractionMimeType({
        fileName: "invite.ics",
        mimeType: "application/octet-stream",
      }),
    ).toBe("text/calendar");
  });
});

const extractFixtureText = async (bytes: ArrayBuffer, mimeType: string) =>
  await extractFileText(testScannedFile({ bytes, mimeType }), undefined, {
    zipNameCodePage: "ibm437",
  });

describe("extractFileText", () => {
  let logs: RecordingLogger | null = null;

  afterEach(() => {
    logs?.restore();
    logs = null;
  });

  test("extracts direct text files", async () => {
    const text = await extractFixtureText(
      toArrayBuffer("hello\nworld"),
      "text/plain",
    );

    expect(text).toBe("hello\nworld");
  });

  test("extracts a CSV saved in windows-1250 as the text it holds", async () => {
    const csv = [
      "Dlužník;Částka;Splatnost",
      "Kořínek Jiří;3 200,00 Kč;15. 4. 2026",
      "Šťastná Lucie;8 750,00 Kč;31. 3. 2026",
    ].join("\n");
    const bytes = encodeText(csv, "windows-1250");
    if (bytes === null) {
      throw new Error("the ledger is writable in windows-1250");
    }

    expect(
      await extractFixtureText(new Uint8Array(bytes).buffer, "text/csv"),
    ).toBe(csv);
  });

  test("keeps the caller's character budget instead of the shared one", async () => {
    const shared = LIMITS.extractedContentMaxChars;
    const bytes = toArrayBuffer("a".repeat(shared + 10));

    expect(await extractFixtureText(bytes, "text/plain")).toHaveLength(shared);
    const kept = await extractFileText(
      testScannedFile({ bytes, mimeType: "text/plain" }),
      undefined,
      { zipNameCodePage: "ibm437", maxChars: shared + 5 },
    );
    expect(kept).toHaveLength(shared + 5);
    const whole = await extractFileText(
      testScannedFile({ bytes, mimeType: "text/plain" }),
      undefined,
      { zipNameCodePage: "ibm437", maxChars: shared + 20 },
    );
    expect(whole).toHaveLength(shared + 10);
  });

  test.each([
    ["message", zfoFile],
    [
      "receipt",
      async () => await sealContent(new TextEncoder().encode(receiptXml())),
    ],
  ] as const)(
    "projects the same readable %s into search and file reads",
    async (_kind, source) => {
      const bytes = await source();
      const text = await extractFixtureText(
        new Uint8Array(bytes).buffer,
        DATA_BOX_MESSAGE_MIME_TYPE,
      );
      expect(text).toBe(
        dataBoxDocumentText(parseDataBoxDocument(bytes).unwrap()),
      );
    },
  );

  test("returns no projection of an unreadable ZFO container", async () => {
    expect(
      await extractFixtureText(
        toArrayBuffer("not a data-box message"),
        DATA_BOX_MESSAGE_MIME_TYPE,
      ),
    ).toBeNull();
  });

  test("extracts PDF text, including Form XObject text", async () => {
    const text = await extractFixtureText(
      await readFixture("xobject-text.pdf"),
      "application/pdf",
    );

    expect(text).toContain("Text inside a Form XObject");
  });

  test.each(["image-only.pdf", "mixed-3pages.pdf"])(
    "%s reaches the OCR queue as successful extraction without text",
    async (name) => {
      // The preview wrapper returns null for worker failures too. Only the
      // durable processing result distinguishes those from an OCR request.
      const result = await extractFileTextResult(
        testScannedFile({
          bytes: await readFixture(name),
          mimeType: "application/pdf",
        }),
        { zipNameCodePage: "ibm437" },
      );
      expect(result.unwrap()).toBeNull();
    },
  );

  test("extracts email headers, body, and supported attachment text", async () => {
    const email = [
      "From: Jane Lawyer <jane@example.com>",
      "To: client@example.org",
      "Subject: Contract draft",
      "Date: Mon, 02 Jun 2026 10:00:00 +0000",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="BND"',
      "",
      "--BND",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Email body text.",
      "--BND",
      "Content-Type: text/plain; charset=utf-8",
      'Content-Disposition: attachment; filename="notes.txt"',
      "",
      "Attachment text.",
      "--BND--",
      "",
    ].join("\r\n");

    const text = await extractFixtureText(
      toArrayBuffer(email),
      "message/rfc822",
    );

    expect(text).toContain("From: Jane Lawyer <jane@example.com>");
    expect(text).toContain("To: client@example.org");
    expect(text).toContain("Subject: Contract draft");
    expect(text).toContain("Email body text.");
    expect(text).toContain("Attachment: notes.txt (text/plain)");
    expect(text).toContain("Attachment text.");
  });

  test("keeps email body when a supported attachment is malformed", async () => {
    const email = [
      "From: Jane Lawyer <jane@example.com>",
      "To: client@example.org",
      "Subject: Contract draft",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="BND"',
      "",
      "--BND",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Email body survives.",
      "--BND",
      "Content-Type: application/pdf",
      'Content-Disposition: attachment; filename="broken.pdf"',
      "",
      "not a pdf",
      "--BND--",
      "",
    ].join("\r\n");

    const text = await extractFixtureText(
      toArrayBuffer(email),
      "message/rfc822",
    );

    expect(text).toContain("Subject: Contract draft");
    expect(text).toContain("Email body survives.");
    expect(text).not.toContain("Attachment: broken.pdf");
  });

  test("records an attachment that fails to extract and one it cannot read", async () => {
    const email = [
      "From: Jane Lawyer <jane@example.com>",
      "To: client@example.org",
      "Subject: Contract draft",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="BND"',
      "",
      "--BND",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Email body survives.",
      "--BND",
      "Content-Type: application/pdf",
      'Content-Disposition: attachment; filename="damaged.pdf"',
      "",
      "%PDF-1.4",
      "not a pdf body",
      "--BND",
      "Content-Type: application/pdf",
      'Content-Disposition: attachment; filename="unknown.pdf"',
      "",
      "not a pdf",
      "--BND--",
      "",
    ].join("\r\n");

    logs = installRecordingLogger();
    const text = await extractFixtureText(
      toArrayBuffer(email),
      "message/rfc822",
    );

    expect(text).toContain("Email body survives.");
    // A damaged document is an unexpected parser failure; content that is
    // not a readable format is an expected skip. Both leave a record.
    expect(
      logs
        .at("WARN")
        .filter(
          ({ message }) => message === "search.extraction.attachment_failed",
        )
        .map(({ attributes }) => attributes?.["attachment.errorCode"]),
    ).toEqual(["malformed"]);
    expect(
      logs
        .at("INFO")
        .filter(
          ({ message }) => message === "search.extraction.attachment_skipped",
        )
        .map(({ attributes }) => attributes?.["attachment.errorCode"]),
    ).toEqual(["unsupported"]);
  });

  test("extracts spreadsheet cells from every sheet", async () => {
    const text = await extractFixtureText(
      await readFixture("schedule.xlsx"),
      XLSX_MIME_TYPE,
    );

    // Header row, both data rows, and the numeric cells: a
    // spreadsheet read off the fit-to-page PDF derivative loses
    // whichever columns did not fit the rendered page.
    expect(text).toContain("Counterparty");
    expect(text).toContain("Acme s.r.o.");
    expect(text).toContain("1250000");
    expect(text).toContain("Beta a.s.");
    expect(text).toContain("2026-12-31");
    // Sheets past the first are reached.
    expect(text).toContain("Termination notice period is three months.");
  });

  test("extracts titles and body text from every slide", async () => {
    const text = await extractFixtureText(
      await readFixture("deck.pptx"),
      PPTX_MIME_TYPE,
    );

    expect(text).toContain("Deal Overview");
    expect(text).toContain("Share purchase agreement");
    expect(text).toContain("Closing set for Q4 2026");
    expect(text).toContain("Key Risks");
    expect(text).toContain("Pending litigation in Brno");
  });

  test("extracts office documents stored under a generic MIME type", async () => {
    const mimeType = resolveExtractionMimeType({
      fileName: "schedule.xlsx",
      mimeType: OCTET_STREAM_MIME_TYPE,
    });
    expect(mimeType).toBe(XLSX_MIME_TYPE);

    const text = await extractFixtureText(
      await readFixture("schedule.xlsx"),
      mimeType,
    );
    expect(text).toContain("Acme s.r.o.");
  });

  /**
   * The worker parses attacker-supplied bytes. A parser that
   * crashes, hangs, or rejects the input must cost this one file's
   * text and nothing more, so the contract is a `null` return rather
   * than a throw that would propagate into the upload pipeline.
   */
  test("returns null for malformed office documents instead of throwing", async () => {
    const truncated = (await readFixture("schedule.xlsx")).slice(0, 512);

    expect(await extractFixtureText(truncated, XLSX_MIME_TYPE)).toBeNull();
    expect(
      await extractFixtureText(
        toArrayBuffer("not a spreadsheet"),
        XLSX_MIME_TYPE,
      ),
    ).toBeNull();
    expect(
      await extractFixtureText(new ArrayBuffer(0), PPTX_MIME_TYPE),
    ).toBeNull();
  });
});

describe("a PDF that holds text its pages do not show", () => {
  const contract = (operators: string) => {
    const pdf = new PdfFixture();
    pdf.addPage().drawText("First page", { x: 72, y: 700, size: 12 });
    const page = pdf.addPage();
    page.drawText("Second page", { x: 72, y: 700, size: 12 });
    page.operators(
      `BT ${operators} /Helvetica 12 Tf 72 600 Td (Liability cap) Tj ET`,
    );
    return testScannedFile({
      bytes: pdf.bytes().buffer,
      mimeType: PDF_MIME_TYPE,
    });
  };

  test("is read without that text", async () => {
    const text = (
      await extractFileTextResult(contract("1 g"), {
        zipNameCodePage: "ibm437",
      })
    ).unwrap();
    expect(text).toContain("First page");
    expect(text).toContain("Second page");
    expect(text).not.toContain("Liability");
  });

  test("is read whole when the text shows", async () => {
    const text = (
      await extractFileTextResult(contract("0 g"), {
        zipNameCodePage: "ibm437",
      })
    ).unwrap();
    expect(text).toContain("Liability cap");
  });
});

describe("a PDF's text is what its pages draw", () => {
  const DRAWN = "Drawn words";
  const attached = (pdf: Uint8Array) =>
    new TextEncoder().encode(
      [
        "From: Jane Lawyer <jane@example.com>",
        "To: client@example.org",
        "Subject: Filing",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="BND"',
        "",
        "--BND",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Email body.",
        "--BND",
        "Content-Type: application/pdf",
        "Content-Transfer-Encoding: base64",
        'Content-Disposition: attachment; filename="filing.pdf"',
        "",
        ...(pdf.toBase64().match(/.{1,76}/gu) ?? []),
        "--BND--",
        "",
      ].join("\r\n"),
    );
  const CARRIERS: Record<
    string,
    (pdf: Uint8Array) => { bytes: Uint8Array; mimeType: string }
  > = {
    "as the file": (bytes) => ({ bytes, mimeType: PDF_MIME_TYPE }),
    "in an e-mail": (pdf) => ({
      bytes: attached(pdf),
      mimeType: "message/rfc822",
    }),
    "under a Word type": (bytes) => ({ bytes, mimeType: DOC_MIME_TYPE }),
  };
  const read = async (carrier: string, pdf: Uint8Array) => {
    const file = CARRIERS[carrier]?.(pdf) ?? panic("Unknown carrier");
    return (
      await extractFileTextResult(
        testScannedFile({
          bytes: new Uint8Array(file.bytes).buffer,
          mimeType: file.mimeType,
        }),
        { zipNameCodePage: "ibm437" },
      )
    ).unwrap();
  };

  for (const carrier of Object.keys(CARRIERS)) {
    test.each(PDF_MARKINGS)(`${carrier}, marked in the %s`, async (marking) => {
      const text = await read(
        carrier,
        markedPdf({ drawn: DRAWN, property: "PROPERTY", marking }),
      );
      expect(text).toContain(DRAWN);
      expect(text).not.toContain("PROPERTY");
    });
  }

  const between = (draw: (page: ReturnType<PdfFixture["addPage"]>) => void) => {
    const pdf = new PdfFixture();
    const words = (text: string) => {
      pdf.addPage().drawText(text, { x: 72, y: 700, size: 12 });
    };
    words("First page.");
    draw(pdf.addPage());
    words("Last page.");
    return pdf.bytes();
  };

  for (const carrier of Object.keys(CARRIERS)) {
    test(`${carrier}, an empty page leaves the text whole`, async () => {
      const text = await read(
        carrier,
        between(() => {}),
      );
      expect(text).toContain("First page.");
      expect(text).toContain("Last page.");
    });

    // Recognition reads the file itself, never a PDF inside it: that one gives
    // the text it has.
    test(`${carrier}, a page drawn without letters`, async () => {
      const text = await read(
        carrier,
        between((page) => {
          page.drawRectangle({ x: 72, y: 400, width: 200, height: 1 });
        }),
      );
      if (carrier === "as the file") {
        expect(text).toBeNull();
        return;
      }
      expect(text).toContain("First page.");
      expect(text).toContain("Last page.");
    });
  }

  test("a PDF of empty pages has no text", async () => {
    const pdf = new PdfFixture();
    pdf.addPage();
    pdf.addPage();
    expect(await read("as the file", pdf.bytes())).toBeNull();
  });

  test("a long PDF in an e-mail is read to its end", async () => {
    const pdf = new PdfFixture();
    for (let page = 1; page <= 61; page += 1) {
      pdf
        .addPage()
        .drawText(`Page number ${page}.`, { x: 72, y: 700, size: 12 });
    }
    const text = await read("in an e-mail", pdf.bytes());
    expect(text).toContain("Page number 1.");
    expect(text).toContain("Page number 61.");
  });
});

test("the page worker cuts no text a reader would take whole or refuse", async () => {
  const pdf = new PdfFixture();
  const lines = Array.from({ length: 40 }, (_, at) =>
    `${at} `.padEnd(100, "words "),
  );
  const pages = Math.ceil(LIMITS.extractedContentMaxChars / 4000) + 10;
  for (let at = 0; at < pages; at += 1) {
    const page = pdf.addPage();
    for (const [line, text] of lines.entries()) {
      page.drawText(text, { x: 20, y: 800 - line * 19, size: 8 });
    }
  }
  const read = (
    await spawnWorker({
      args: [PDF_PAGES_WORKER_MODE, String(PDF_PAGE_TEXTS_MAX_CHARS)],
      env: {},
      stdin: new Blob([Uint8Array.from(pdf.bytes())]),
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      workerPath: `${import.meta.dir}/extraction-worker.ts`,
    })
  ).unwrap();
  const { texts } = v.parse(
    v.object({ texts: v.array(v.string()) }),
    JSON.parse(read),
  );
  expect(texts).toHaveLength(pages);
  expect(texts.at(-1)).toBe(texts.at(0));
  expect(texts.join("").length).toBeGreaterThan(
    LIMITS.extractedContentMaxChars,
  );
  expect(PDF_PAGE_TEXTS_MAX_CHARS).toBeGreaterThan(
    LIMITS.agentSkillResourceMaxChars + 1,
  );
});

describe("the page texts recognition may use", () => {
  const read = async (bytes: Uint8Array, timeoutMs: number) =>
    (
      await readShownPdfPageTextsResult(Uint8Array.from(bytes).buffer, {
        signal: new AbortController().signal,
        timeoutMs, // timeout under test
      })
    ).unwrap();
  const contract = () => {
    const pdf = new PdfFixture();
    const first = pdf.addPage();
    first.drawText("First page", { x: 72, y: 700, size: 12 });
    first.operators("BT 1 g /Helvetica 12 Tf 72 600 Td (Unseen words) Tj ET");
    pdf.addPage().operators("0.3 g 60 60 480 680 re f");
    return pdf.bytes();
  };

  test("hold what a page shows and name the pages without a text", async () => {
    expect(
      await read(contract(), LIMITS.documentProcessingExtractionTimeoutMs),
    ).toEqual({
      texts: ["First page", ""],
      unreadPages: [2],
    });
  });

  test("a page that shows nothing but spaces has no text", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage();
    page.operators("0.3 g 60 60 480 480 re f");
    page.drawText("   ", { x: 72, y: 700, size: 12 });
    page.operators("BT 1 g /Helvetica 12 Tf 72 600 Td (Unseen words) Tj ET");
    expect(
      await read(pdf.bytes(), LIMITS.documentProcessingExtractionTimeoutMs),
    ).toEqual({ texts: [""], unreadPages: [1] });
  });

  test("are none for a file the check could not finish or read", async () => {
    expect(await read(contract(), 2)).toBeNull();
    expect(
      await read(
        new TextEncoder().encode("not a PDF"),
        LIMITS.documentProcessingExtractionTimeoutMs,
      ),
    ).toBeNull();
  });
});
