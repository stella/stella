import { Result, TaggedError } from "better-result";

import { scanStreamingXmlElements } from "@stll/docx-core/xml";
import { readDocxZip, ZipArchive } from "@stll/docx-core/zip";
import { applyLetterhead } from "@stll/folio-core";

class LetterheadApplicationError extends TaggedError(
  "LetterheadApplicationError",
)<{
  message: string;
}> {}

type DocumentLetterheadOptions = {
  document: Uint8Array;
  letterhead: Uint8Array;
  /** Only a freshly compiled document can have a known generated page footer. */
  kind: "generated" | "template";
};

export const applyDocumentLetterhead = async ({
  document,
  letterhead,
  kind,
}: DocumentLetterheadOptions) => {
  const result = await applyLetterhead({
    document,
    letterhead,
    ifDocumentHasHeaders:
      kind === "generated" ? "generated-footer" : "skip-if-present",
  });
  if (Result.isError(result)) {
    let message =
      "Could not apply the letterhead. Check the DOCX headers and footers or turn off letterhead.";
    if (result.error.code === "unsupported_multiple_sections") {
      message =
        "Letterhead requires a single section. Use a single-section document or turn off letterhead.";
    } else if (result.error.code === "unsupported_linked_media") {
      message =
        "Use embedded images in the letterhead and remove linked media.";
    }
    return Result.err(new LetterheadApplicationError({ message }));
  }
  if (result.value.reason === "letterhead_has_no_headers") {
    return Result.err(
      new LetterheadApplicationError({
        message: "Add a header or footer to the letterhead DOCX.",
      }),
    );
  }
  return Result.ok(result.value.docx);
};

// A normal blank document already has a paper size and styles. Neither should
// become part of the organization setting if absent from the source.
async function emptyCarrier() {
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.set(
    "_rels/.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.set(
    "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p/><w:sectPr/></w:body></w:document>',
  );
  return zip.generate();
}

const invalidLetterhead = () =>
  new LetterheadApplicationError({
    message: "Could not read the letterhead DOCX.",
  });

async function unsupportedLayout(docx: Uint8Array) {
  const zip = await readDocxZip(docx);
  for (const path of zip.paths()) {
    if (!/^word\/(?:header\d+|footer\d+|styles|document)\.xml$/u.test(path)) {
      continue;
    }
    const xml = await zip.entry(path)?.text();
    if (!xml) {
      return invalidLetterhead();
    }
    let message: string | undefined;
    const scan = scanStreamingXmlElements(xml, ({ element }) => {
      const name = element.name?.split(":").at(-1);
      if (name === "txbxContent") {
        message =
          "Move text out of text boxes into header or footer paragraphs or tables.";
      }
      if (
        name === "numId" &&
        Object.entries(element.attributes ?? {}).some(
          ([key, value]) =>
            key.split(":").at(-1) === "val" && !/^0+$/u.test(String(value)),
        )
      ) {
        message =
          "Replace automatic list numbering in the letterhead with plain text.";
      }
      if (
        name === "pgSz" &&
        Object.values(element.attributes ?? {}).includes("landscape")
      ) {
        message = "Use a portrait letterhead DOCX.";
      }
    });
    if (scan.status === "unsupported") {
      return invalidLetterhead();
    }
    if (message) {
      return new LetterheadApplicationError({ message });
    }
  }
  return null;
}

/** Project onto a new package so no donor body, comments or unrelated parts reach storage. */
export const validateLetterhead = async (letterhead: Uint8Array) => {
  const empty = await Result.tryPromise({
    try: emptyCarrier,
    catch: invalidLetterhead,
  });
  if (Result.isError(empty)) {
    return Result.err(empty.error);
  }
  const normalized = await applyDocumentLetterhead({
    document: empty.value,
    letterhead,
    kind: "template",
  });
  if (Result.isError(normalized)) {
    return normalized;
  }
  const layout = await Result.tryPromise({
    try: async () => await unsupportedLayout(normalized.value),
    catch: invalidLetterhead,
  });
  if (Result.isError(layout)) {
    return Result.err(layout.error);
  }
  if (layout.value) {
    return Result.err(layout.value);
  }
  return normalized;
};
