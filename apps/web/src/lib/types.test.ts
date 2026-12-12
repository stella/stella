import { describe, expect, test } from "bun:test";

import {
  EML_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  MSG_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
  PPTX_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";

import { isEmailFile, isMarkdownFile, isPlainTextFile } from "@/lib/consts";
import { isFileDisplayable } from "@/lib/types";

describe("native office file displayability", () => {
  test("allows XLSX and PPTX files to open without a PDF derivative", () => {
    for (const mimeType of [
      XLSX_MIME_TYPE,
      PPTX_MIME_TYPE,
      `${XLSX_MIME_TYPE}; charset=binary`,
      PPTX_MIME_TYPE.toUpperCase(),
    ]) {
      expect(
        isFileDisplayable({
          mimeType,
          pdfFileId: null,
          encrypted: false,
        }),
      ).toBe(true);
    }
  });
});

describe("markdown file displayability", () => {
  test("detects markdown from MIME type and filename", () => {
    expect(
      isMarkdownFile({
        fileName: "notes.txt",
        mimeType: `${MARKDOWN_MIME_TYPE}; charset=utf-8`,
      }),
    ).toBe(true);
    expect(
      isMarkdownFile({
        fileName: "notes.markdown",
        mimeType: "application/octet-stream",
      }),
    ).toBe(true);
  });

  test("allows non-encrypted markdown files to open without a PDF derivative", () => {
    expect(
      isFileDisplayable({
        fileName: "notes.md",
        mimeType: "application/octet-stream",
        pdfFileId: null,
        encrypted: false,
      }),
    ).toBe(true);
  });

  test("does not open encrypted markdown without a PDF derivative", () => {
    expect(
      isFileDisplayable({
        fileName: "notes.md",
        mimeType: MARKDOWN_MIME_TYPE,
        pdfFileId: null,
        encrypted: true,
      }),
    ).toBe(false);
  });
});

describe("plain text file displayability", () => {
  test("detects plain text from MIME type and filename", () => {
    expect(
      isPlainTextFile({
        fileName: "notes.bin",
        mimeType: `${PLAIN_TEXT_MIME_TYPE}; charset=utf-8`,
      }),
    ).toBe(true);
    expect(
      isPlainTextFile({
        fileName: "Notes.TXT",
        mimeType: "application/octet-stream",
      }),
    ).toBe(true);
    expect(
      isPlainTextFile({
        fileName: "notes.md",
        mimeType: "application/octet-stream",
      }),
    ).toBe(false);
  });

  test("allows non-encrypted plain text to open without a PDF derivative", () => {
    expect(
      isFileDisplayable({
        fileName: "notes.txt",
        mimeType: "application/octet-stream",
        pdfFileId: null,
        encrypted: false,
      }),
    ).toBe(true);
  });

  test("does not open encrypted plain text without a PDF derivative", () => {
    expect(
      isFileDisplayable({
        fileName: "notes.txt",
        mimeType: PLAIN_TEXT_MIME_TYPE,
        pdfFileId: null,
        encrypted: true,
      }),
    ).toBe(false);
  });
});

describe("email file displayability", () => {
  test("detects email files from MIME type and filename", () => {
    expect(
      isEmailFile({
        fileName: "message.bin",
        mimeType: EML_MIME_TYPE,
      }),
    ).toBe(true);
    expect(
      isEmailFile({
        fileName: "thread.MSG",
        mimeType: "application/octet-stream",
      }),
    ).toBe(true);
  });

  test("allows non-encrypted email files to open without a PDF derivative", () => {
    expect(
      isFileDisplayable({
        fileName: "thread.eml",
        mimeType: "application/octet-stream",
        pdfFileId: null,
        encrypted: false,
      }),
    ).toBe(true);
    expect(
      isFileDisplayable({
        fileName: "thread.msg",
        mimeType: MSG_MIME_TYPE,
        pdfFileId: null,
        encrypted: false,
      }),
    ).toBe(true);
  });

  test("does not open encrypted email without a PDF derivative", () => {
    expect(
      isFileDisplayable({
        fileName: "thread.eml",
        mimeType: EML_MIME_TYPE,
        pdfFileId: null,
        encrypted: true,
      }),
    ).toBe(false);
  });
});
