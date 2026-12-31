import { Result } from "better-result";
import {
  type Attr,
  type Document,
  type Element,
  parseXmlDocument,
} from "slimdom";

import { loadDocxArchive } from "./archive.ts";
import { downloadFindings } from "./download-findings.ts";
import { OOXML_NS } from "./namespaces.ts";

const PROPERTY_FIELDS = new Set([
  "creator",
  "lastmodifiedby",
  "company",
  "manager",
  "template",
  "title",
  "subject",
  "keywords",
  "keyword",
  "description",
  "initial-creator",
  "printed-by",
  "user-defined",
  "category",
  "contentstatus",
]);
const PROPERTY_ATTRIBUTES = new Set(["href", "name", "title"]);
const OFFICE_IDENTITY_ATTRIBUTE_POLICIES = {
  author: { type: "replace", replacement: "Author" },
  initials: { type: "replace", replacement: "A" },
  userid: { type: "remove" },
  providerid: { type: "remove" },
  displayname: { type: "replace", replacement: "Author" },
  email: { type: "remove" },
  emailaddress: { type: "remove" },
  name: { type: "replace", replacement: "Author" },
} as const;
const IDENTITY_ATTRIBUTES = new Set(
  Object.keys(OFFICE_IDENTITY_ATTRIBUTE_POLICIES).filter(
    (name) => name !== "name",
  ),
);
export const officeIdentityAttributePolicy = (name: string) =>
  Object.entries(OFFICE_IDENTITY_ATTRIBUTE_POLICIES).find(
    ([key]) => key === name.toLowerCase(),
  )?.[1];

export const isOfficeCollaborationPart = (part: string): boolean =>
  /^(?:content\.xml|(?:word|xl|ppt)\/.*\.xml)$/iu.test(part);
const NAMED_IDENTITIES = new Set([
  "person",
  "author",
  "cmauthor",
  "commentauthor",
  "mention",
]);
const DC_NAMESPACE = "http://purl.org/dc/elements/1.1/";

/** All XML parts in which office producers store properties or collaboration identities. */
export const isOfficeIdentityPart = (part: string): boolean =>
  /^(?:docProps\/(?:core|app|custom)\.xml|meta\.xml)$/iu.test(part) ||
  isOfficeCollaborationPart(part);

export type OfficeIdentityField =
  | { type: "text"; node: Element; field: string }
  | { type: "attribute"; node: Attr; field: string };

/** Internal reference IDs and document/comment body text are deliberately excluded. */
export const officeIdentityFields = (
  document: Document,
  part: string,
): OfficeIdentityField[] => {
  const result: OfficeIdentityField[] = [];
  const propertyPart = /^(?:docProps\/(?:core|app)\.xml|meta\.xml)$/iu.test(
    part,
  );
  const customPart = /^docProps\/custom\.xml$/iu.test(part);
  for (const element of document.getElementsByTagNameNS("*", "*")) {
    const name = element.localName.toLowerCase();
    const propertyField = propertyPart && PROPERTY_FIELDS.has(name);
    const customField = customPart && name === "property";
    const authorText =
      /^xl\/comments[^/]*\.xml$/iu.test(part) && name === "author";
    const odfCreator =
      part === "content.xml" &&
      element.namespaceURI === DC_NAMESPACE &&
      name === "creator";
    if (propertyField || customField || authorText || odfCreator) {
      result.push({ type: "text", node: element, field: element.localName });
    }
    for (const attribute of element.attributes) {
      const attr = attribute.localName.toLowerCase();
      if (!(
        (propertyField && PROPERTY_ATTRIBUTES.has(attr)) ||
        (customField && attr === "name") ||
        (!propertyPart &&
          !customPart &&
          (IDENTITY_ATTRIBUTES.has(attr) ||
            (attr === "name" && NAMED_IDENTITIES.has(name))))
      )) {
        continue;
      }
      result.push({
        type: "attribute",
        node: attribute,
        field: `${element.localName}@${attribute.localName}`,
      });
    }
  }
  return result;
};

const WORD_NAMESPACES = new Set<string>([
  OOXML_NS.w,
  "http://purl.oclc.org/ooxml/wordprocessingml/main",
]);
const XML_INSPECTION_BYTES = 16 * 1024 * 1024;

/** Count declarations, including inherited formatting in styles, without returning document text. */
const inspectParts = async (
  buffer: ArrayBuffer,
  sharing?: {
    part?: (path: string) => void;
    document: (doc: Document, path: string) => void;
  },
) => {
  const inspected = await Result.tryPromise(async () => {
    const archive = await loadDocxArchive(buffer);
    const counts = { hidden: 0, comments: 0, metadata: 0 };
    let remaining = XML_INSPECTION_BYTES;
    let main = false;
    for (const { path, size } of archive.zip.entries()) {
      sharing?.part?.(path);
      if (!isOfficeIdentityPart(path)) {
        continue;
      }
      remaining -= size;
      if (remaining < 0) {
        return { status: "unavailable" } as const;
      }
      const bytes = await archive.readEntryUint8(path);
      if (!bytes) {
        return { status: "unavailable" } as const;
      }
      const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (/<!DOCTYPE/iu.test(xml)) {
        return { status: "unavailable" } as const;
      }
      const doc = parseXmlDocument(xml);
      sharing?.document(doc, path);
      if (path.toLowerCase() === "word/document.xml") {
        main =
          doc.documentElement?.localName === "document" &&
          WORD_NAMESPACES.has(doc.documentElement.namespaceURI ?? "");
      }
      for (const field of officeIdentityFields(doc, path)) {
        if (
          field.type === "text"
            ? field.node.textContent?.trim()
            : field.node.value.trim()
        ) {
          counts.metadata++;
        }
      }
      for (const element of doc.getElementsByTagNameNS("*", "*")) {
        const ns = element.namespaceURI;
        if (!ns || !WORD_NAMESPACES.has(ns)) {
          continue;
        }
        if (element.localName === "comment") {
          counts.comments++;
        }
        if (
          element.localName === "vanish" ||
          element.localName === "webHidden"
        ) {
          const value = element.getAttributeNS(ns, "val");
          if (value !== "0" && value !== "off" && value !== "false") {
            counts.hidden++;
          }
        }
      }
    }
    return main
      ? ({ status: "inspected", counts } as const)
      : ({ status: "unavailable" } as const);
  });
  return inspected.isOk()
    ? inspected.value
    : ({ status: "unavailable" } as const);
};

export const inspectDocxExport = async (buffer: ArrayBuffer) =>
  await inspectParts(buffer);

const TRACKED =
  /^(?:ins|del|moveFrom|moveTo|cellIns|cellDel|cellMerge|.*PrChange|tblGridChange|numberingChange|conflictIns|conflictDel)$/u;
const STRUCTURAL_PART =
  /^(?:\[Content_Types\]\.xml|_rels\/\.rels|word\/_rels\/[^/]+\.rels|word\/(?:document|settings|styles|stylesWithEffects|numbering|fontTable|webSettings|header\d*|footer\d*|comments\w*|footnotes|endnotes|people|theme\/theme\d+)\.xml|docProps\/(?:core|app|custom)\.xml)$/iu;

const wordElement = (node: Element) =>
  WORD_NAMESPACES.has(node.namespaceURI ?? "");
const hiddenDeclaration = (node: Element) =>
  wordElement(node) &&
  ["vanish", "webHidden", "specVanish"].includes(node.localName) &&
  !["off", "0", "false"].includes(
    node.getAttributeNS(node.namespaceURI, "val") ?? "",
  );

const alternativeText = (node: Element) => {
  if (node.localName === "docPr" || node.localName === "cNvPr") {
    return [node.getAttribute("title"), node.getAttribute("descr")]
      .filter(Boolean)
      .join(" ")
      .trim();
  }
  return node.localName === "shape"
    ? (node.getAttribute("alt")?.trim() ?? "")
    : "";
};

/** Details an author should see before sharing the original file. */
export const inspectDocxForSharing = async (buffer: ArrayBuffer) => {
  const details = {
    alternativeText: false,
    changes: 0,
    notes: 0,
    embedded: 0,

    properties: false,
    hidden: false,
  };
  const authors = new Set<string>();
  const inspection = { unsupported: false };
  const result = await inspectParts(buffer, {
    part(path) {
      if (path.endsWith("/")) {
        return;
      }
      if (/^word\/(?:embeddings|media)\//iu.test(path)) {
        details.embedded++;
      } else if (!STRUCTURAL_PART.test(path)) {
        inspection.unsupported = true;
      }
    },
    document(doc, path) {
      const main = path === "word/document.xml";
      for (const field of officeIdentityFields(doc, path)) {
        const value = (
          field.type === "text" ? field.node.textContent : field.node.value
        )?.trim();
        if (!value) {
          continue;
        }
        if (
          /^(?:creator|lastModifiedBy)$|@(?:author|displayname)$/iu.test(
            field.field,
          )
        ) {
          // Bound the preview, even for a document with many reviewers.
          if (authors.size < 5) {
            authors.add(value.slice(0, 100));
          }
        } else {
          details.properties = true;
        }
      }

      const nodes = Array.from(doc.getElementsByTagNameNS("*", "*"));
      if (
        nodes.some(
          (node) =>
            node.localName === "AlternateContent" ||
            node.localName === "Choice" ||
            node.localName === "Fallback",
        )
      ) {
        inspection.unsupported = true;
      }
      if (nodes.some((node) => alternativeText(node) !== "")) {
        details.alternativeText = true;
      }
      for (const node of nodes) {
        if (!wordElement(node)) {
          continue;
        }
        const name = node.localName;
        if (TRACKED.test(name)) {
          details.changes++;
        }
        if (
          (name === "footnote" || name === "endnote") &&
          (node.getAttributeNS(node.namespaceURI, "type") ?? "normal") ===
            "normal"
        ) {
          details.notes++;
        }
        if (hiddenDeclaration(node)) {
          details.hidden = true;
        }
        if (
          [
            "fldChar",
            "fldSimple",
            "instrText",
            "altChunk",
            "txbxContent",
            "subDoc",
            "dataBinding",
          ].includes(name)
        ) {
          inspection.unsupported = true;
        }
      }
      if (main && doc.getElementsByTagNameNS("*", "body").length !== 1) {
        inspection.unsupported = true;
      }
    },
  });
  if (result.status !== "inspected") {
    return { status: "unavailable" } as const;
  }
  return {
    status: "inspected",
    findings: {
      ...details,
      authors: Array.from(authors),
      comments: result.counts.comments,
      incomplete: inspection.unsupported,
    },
  } as const;
};

/** Inspect the outgoing copy. Never return text, identities or relationship targets. */
export const inspectWordDownload = async (buffer: ArrayBuffer) => {
  const findings = downloadFindings(wordElement, TRACKED);
  const inspected = await inspectParts(buffer, {
    document: findings.document,
  });
  return inspected.status === "inspected" ? findings.result() : inspected;
};
