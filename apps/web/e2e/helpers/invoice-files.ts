import { panic } from "better-result";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { parseStreamingXml, type XmlElement } from "@stll/docx-core/xml";
import { initSync, PdfDocument } from "@stll/pdf-engine";

const enginePath = createRequire(import.meta.url).resolve(
  "@stll/pdf-engine/darkline.wasm",
);

/** Printed text without its spacing, which depends on layout and language. */
export const withoutSpaces = (text: string) => text.replaceAll(/\s/gu, "");

/** Everything a PDF prints, as `withoutSpaces` leaves it. */
export const printedText = (bytes: Uint8Array) => {
  initSync({ module: readFileSync(enginePath) });
  const document = new PdfDocument(bytes);
  try {
    return withoutSpaces(
      Array.from({ length: document.pageCount }, (_, page) =>
        document.text(page),
      ).join(""),
    );
  } finally {
    document.free();
  }
};

/** A LEDES 1998B file: a record per invoice line, keyed by the header. */
export const readLedes = (bytes: Uint8Array) => {
  const [format, header, ...records] = new TextDecoder()
    .decode(bytes)
    .trimEnd()
    .split("\r\n")
    .map((record) =>
      record.endsWith("[]")
        ? record.slice(0, -"[]".length)
        : panic("A LEDES record is not closed"),
    );
  if (format !== "LEDES1998B" || header === undefined) {
    return panic("The file is not LEDES 1998B");
  }
  const names = header.split("|");
  return records.map((record) => {
    const fields = record.split("|");
    if (fields.length !== names.length) {
      return panic("A LEDES record does not match its header");
    }
    return Object.fromEntries(
      names.map((name, index) => [name, fields[index]]),
    );
  });
};

const children = (node: XmlElement, name: string) =>
  (node.elements ?? []).filter((child) => child.name === name);

const child = (node: XmlElement, name: string) => {
  const [found, ...others] = children(node, name);
  return found === undefined || others.length > 0
    ? panic(`${node.name ?? "The document"} does not hold one ${name}`)
    : found;
};

const text = (node: XmlElement, name: string) =>
  (child(node, name).elements ?? []).map((leaf) => leaf.text).join("");

/** What an ISDOC invoice states: its number, lines and totals. */
export const readIsdoc = (bytes: Uint8Array) => {
  const parsed = parseStreamingXml(new TextDecoder().decode(bytes));
  if (parsed.status !== "parsed") {
    return panic("The ISDOC file is not valid XML");
  }
  const invoice =
    parsed.value.name === "Invoice"
      ? parsed.value
      : child(parsed.value, "Invoice");
  const totals = child(invoice, "LegalMonetaryTotal");
  return {
    number: text(invoice, "ID"),
    issueDate: text(invoice, "IssueDate"),
    vat: text(child(invoice, "TaxTotal"), "TaxAmount"),
    net: text(totals, "TaxExclusiveAmount"),
    total: text(totals, "TaxInclusiveAmount"),
    payable: text(totals, "PayableAmount"),
    lines: children(child(invoice, "InvoiceLines"), "InvoiceLine").map(
      (line) => ({
        description: text(child(line, "Item"), "Description"),
        quantity: text(line, "InvoicedQuantity"),
        net: text(line, "LineExtensionAmount"),
        vat: text(line, "LineExtensionTaxAmount"),
      }),
    ),
  };
};
