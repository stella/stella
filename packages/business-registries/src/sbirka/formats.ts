import { Result } from "better-result";
import { SaxesParser } from "saxes";

import type { SbirkaDownload } from "./types.js";

const PDF_CONTENT_TYPE = "application/pdf";
const XHTML_CONTENT_TYPE = "application/xhtml+xml";
const XHTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const XML_CHUNK_BYTES = 64 * 1024;

// PDF markers are ASCII bytes; each byte is read as its own character, so
// binary content around them is never decoded as text.
const byteText = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

const isPdf = (bytes: Uint8Array): boolean =>
  /^%PDF-[12]\.\d(?:\r|\n)/u.test(byteText(bytes.subarray(0, 16))) &&
  byteText(bytes.subarray(-1024)).trimEnd().endsWith("%%EOF");

const isXhtml = (bytes: Uint8Array): boolean => {
  const littleEndian = bytes.at(0) === 0xff && bytes.at(1) === 0xfe;
  const bigEndian = bytes.at(0) === 0xfe && bytes.at(1) === 0xff;
  const defaultEncoding = littleEndian ? "utf-16le" : "utf-8";
  const decoder = new TextDecoder(bigEndian ? "utf-16be" : defaultEncoding, {
    fatal: true,
  });
  const parser = new SaxesParser({ xmlns: true });
  let isRootXhtml: boolean | undefined;
  // The parser reports errors through a callback, so the flag lives on an
  // object the checks below read after each write.
  const parse = { invalid: false };
  parser.on("opentag", ({ local, uri }) => {
    isRootXhtml ??= local === "html" && uri === XHTML_NAMESPACE;
  });
  parser.on("error", () => {
    parse.invalid = true;
  });
  // Saxes checks well-formed XML and namespace information without executing
  // any content or resolving external declarations. Only original bytes leave
  // this process. No HTML preview or extraction is requested by this check.
  for (let start = 0; start < bytes.length; start += XML_CHUNK_BYTES) {
    const chunk = bytes.subarray(start, start + XML_CHUNK_BYTES);
    const decoded = Result.try({
      try: () => decoder.decode(chunk, { stream: true }),
      catch: () => null,
    }).unwrapOr(null);
    if (decoded === null) {
      return false;
    }
    parser.write(decoded);
    if (parse.invalid || isRootXhtml === false) {
      return false;
    }
  }
  const tail = Result.try({
    try: () => decoder.decode(),
    catch: () => null,
  }).unwrapOr(null);
  if (tail === null) {
    return false;
  }
  parser.write(tail).close();
  return isRootXhtml === true && !parse.invalid;
};

const sniffableXmlMimeTypes = new Set([
  "application/octet-stream",
  "application/xml",
  "text/html",
  "text/xml",
  XHTML_CONTENT_TYPE,
]);

export const sbirkaFileFormat = (
  bytes: Uint8Array,
  mediaType: string | null,
): SbirkaDownload["contentType"] | null => {
  const declared = mediaType?.split(";").at(0)?.trim().toLowerCase();
  // An empty media type declares nothing, like an absent one.
  const mimeType = declared === "" ? undefined : declared;
  if (
    (mimeType === undefined ||
      mimeType === PDF_CONTENT_TYPE ||
      mimeType === "application/octet-stream") &&
    isPdf(bytes)
  ) {
    return PDF_CONTENT_TYPE;
  }
  if (
    (mimeType === undefined || sniffableXmlMimeTypes.has(mimeType)) &&
    isXhtml(bytes)
  ) {
    return XHTML_CONTENT_TYPE;
  }
  return null;
};
