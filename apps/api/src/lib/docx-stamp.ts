/**
 * DOCX document-reference injection and extraction.
 *
 * Injects a visible footer and invisible custom properties
 * into DOCX files for document provenance tracking. Uses
 * ZipArchive to manipulate the OOXML package; each part is read
 * once (see `files/ooxml-part.ts`) and edited in place.
 *
 * Nothing here substitutes text the author wrote. A `{{ ... }}` sequence in a
 * DOCX belongs to the docxtpl Jinja template grammar, so this module must
 * never claim a spelling inside those braces: the footer and the custom
 * properties are the only things it writes.
 */
import { panic, Result, TaggedError } from "better-result";

import {
  isVerificationCode,
  VERIFICATION_CODE_ALPHABET,
  VERIFICATION_CODE_LENGTH,
} from "@stll/api-contract";
import { classifyFailure, declareFingerprintFields } from "@stll/errors";

import { DESKTOP_EDIT_FILE_TYPE_CONFIG } from "@/api/lib/desktop-edit-file-types";
import type { DocxArchive } from "@/api/lib/docx-archive";
import { DocxArchiveError, loadDocxArchive } from "@/api/lib/docx-archive";
import {
  attributeOf,
  editPart,
  insertion,
  listItemName,
  missingDeclarations,
  namespacedAttributeOf,
  PACKAGE_LISTS,
  partElementText,
  readContainerElements,
  readPackageList,
  readPartElements,
  removal,
} from "@/api/lib/files/ooxml-part";
import type {
  ElementKind,
  PackageList,
  PackageListKind,
  PartEdit,
  PartElement,
} from "@/api/lib/files/ooxml-part";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const STAMP_BOOKMARK = "stella_dms_ref";
const STAMP_HYPERLINK_REL_ID = "rId_stella_vcode";
const STAMP_PROPERTY_NAMES = ["stella-ref", "stella-code"] as const;
const CUSTOM_PROPS_PATH = "docProps/custom.xml";
const CONTENT_TYPES_PATH = "[Content_Types].xml";
const ROOT_RELS_PATH = "_rels/.rels";
const DOCUMENT_PATH = "word/document.xml";
const DOCUMENT_RELS_PATH = "word/_rels/document.xml.rels";

const CUSTOM_PROPS_NS =
  "http://schemas.openxmlformats.org/officeDocument/2006/" +
  "custom-properties";
const VT_NS =
  "http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes";
const CUSTOM_PROPS_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.custom-properties+xml";

const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CUSTOM_PROPS_REL_TYPE =
  "http://schemas.openxmlformats.org/officeDocument/2006/" +
  "relationships/custom-properties";
/** A Word document uses one of these pairs throughout: transitional or strict. */
const WORD_NAMESPACES = [
  {
    word: "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    relationships:
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  },
  {
    word: "http://purl.oclc.org/ooxml/wordprocessingml/main",
    relationships: "http://purl.oclc.org/ooxml/officeDocument/relationships",
  },
] as const;
type WordNamespaces = (typeof WORD_NAMESPACES)[number];

const WORD: ReadonlySet<string> = new Set(
  WORD_NAMESPACES.map(({ word }) => word),
);
const RELATIONSHIPS: ReadonlySet<string> = new Set(
  WORD_NAMESPACES.map(({ relationships }) => relationships),
);

const FOOTER_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument" +
  ".wordprocessingml.footer+xml";

/** DOCX MIME types we handle. */
const DOCX_MIME_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument" +
    ".wordprocessingml.document",
]);

/** OOXML custom property format identifier (fixed by spec). */
const FMTID = "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}";

// ── Top-level regex (oxlint: prefer-regex-literals) ───────────

const WID_RE = /w:id="(?<id>\d+)"/gu;
/** What follows {@link STAMP_BOOKMARK} in the name of a stamp's bookmark. */
const STAMP_BOOKMARK_SUFFIX_RE = /^(?:_\d+)?$/u;
const FOOTER_FILE_RE = /^word\/footer\d+\.xml$/u;
const STRIP_PATH_RE = /^.*\//u;
const LINE_BREAK_RE = /[\n\r\u2028\u2029]/u;

const VERIFICATION_CODE_PREFIX = "stl:";
const VERIFICATION_CODE_CHARACTERS: ReadonlySet<string> = new Set(
  VERIFICATION_CODE_ALPHABET,
);

export class DocxStampError extends TaggedError("DocxStampError")<{
  message: string;
  reason: "unreadable-part" | "too-many-footer-parts";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

// ── Public API ──────────────────────────────────────────

export const isStampableDocx = (mimeType: string, sizeBytes: number): boolean =>
  DOCX_MIME_TYPES.has(mimeType) && sizeBytes <= LIMITS.docxStampMaxBytes;

const unreadablePart = (
  part: PackageListKind | "document" | "footer",
): DocxStampError =>
  new DocxStampError({
    message: `The ${part} part of the DOCX is not readable XML`,
    reason: "unreadable-part",
  });

/** Why a part the reference is read from or written to was not opened. */
type StampPartError = DocxArchiveError | DocxStampError;

const partsSkipped = failureSink({
  event: "files.document_reference_parts_skipped",
  expected: [],
});

/**
 * One record for each reason a file's parts were passed over. The file is the
 * person's own, so its broken parts are not a failure of this code.
 */
const reportSkippedParts = (
  operation: "extract" | "strip",
  skipped: readonly StampPartError[],
): void => {
  const byReason = Map.groupBy(skipped, ({ reason }) => reason);
  for (const [reason, [error, ...others]] of byReason) {
    observeFailure(classifyFailure(error, "request_invalid"), {
      sink: partsSkipped,
      ctx: { operation, phase: reason },
      measures: { skippedParts: others.length + 1 },
    });
  }
};

/** What a part holds; null when it is absent, or noted as `skipped`. */
const openedPart = <T>(
  loaded: Result<T | null, StampPartError>,
  skipped: StampPartError[],
): T | null => {
  if (Result.isError(loaded)) {
    skipped.push(loaded.error);
    return null;
  }
  return loaded.value;
};

/**
 * The list a package part holds, or null when the part is absent or empty. A
 * list holds a few kilobytes, so one above the limit is refused before it is
 * inflated.
 */
const loadPackageList = async (
  archive: DocxArchive,
  path: string,
  kind: PackageListKind,
): Promise<Result<PackageList | null, StampPartError>> => {
  const entry = archive.zip.entry(path);
  if (entry !== undefined && entry.size > LIMITS.docxStampPackagePartMaxBytes) {
    return Result.err(
      new DocxArchiveError({
        message: `The ${kind} part of the DOCX exceeds its size limit`,
        reason: "entry-too-large",
      }),
    );
  }
  const xml = await archive.readEntryString(path);
  if (!xml) {
    return Result.ok(null);
  }
  const list = readPackageList(xml, PACKAGE_LISTS[kind]);
  return list === null ? Result.err(unreadablePart(kind)) : Result.ok(list);
};

/**
 * Confirm that an archive is a DOCX from its package manifest, not from a
 * caller-controlled MIME type. Both the main part and its exact OOXML content
 * type must agree, so an XLSX, PPTX, or arbitrary ZIP is never rewritten.
 */
const isDocxArchive = async (
  archive: DocxArchive,
  skipped: StampPartError[],
): Promise<boolean> => {
  const { mainPartContentType, mainPartPath } =
    DESKTOP_EDIT_FILE_TYPE_CONFIG.docx;
  if (!archive.zip.has(mainPartPath)) {
    return false;
  }

  const contentTypes = openedPart(
    await loadPackageList(archive, CONTENT_TYPES_PATH, "contentTypes"),
    skipped,
  );
  return (
    contentTypes?.items.some(
      (override) =>
        attributeOf(override, "PartName") === `/${mainPartPath}` &&
        attributeOf(override, "ContentType") === mainPartContentType,
    ) === true
  );
};

/**
 * Inject the document reference into a DOCX file. Adds:
 * 1. Custom properties (stella-ref, stella-code)
 * 2. A visible right-aligned footer
 *
 * Only called when the user explicitly requests the reference.
 * Idempotent: an existing stella reference is updated, not duplicated.
 * Rejects with `DocxArchiveError` when the buffer is not a readable DOCX
 * archive or a part exceeds its limit, and with `DocxStampError` when a part
 * the reference is written to is not XML.
 */
export const injectStamp = async (
  docxBuffer: ArrayBuffer,
  stamp: string,
  verificationCode: string,
  frontendUrl: string,
): Promise<ArrayBuffer> => {
  const archive = await loadDocxArchive(docxBuffer);

  const injected = await Result.gen(async function* () {
    yield* Result.await(
      injectCustomProperties(archive, { stamp, verificationCode }),
    );
    yield* Result.await(
      injectFooter(archive, {
        stamp,
        verificationCode,
        verifyUrl: `${frontendUrl}/verify/${verificationCode}`,
      }),
    );
    return Result.ok();
  });
  if (Result.isError(injected)) {
    return await Promise.reject(injected.error);
  }

  return archive.zip.generate().then((written) => written.buffer);
};

type DocxArchiveLoad =
  | { readonly kind: "loaded"; readonly archive: DocxArchive }
  | { readonly kind: "unreadable" };

const loadStampArchive = async (
  docxBuffer: ArrayBuffer | Uint8Array,
): Promise<DocxArchiveLoad> => {
  const loaded = await Result.tryPromise(
    async () => await loadDocxArchive(docxBuffer),
  );
  return Result.isError(loaded)
    ? { kind: "unreadable" }
    : { kind: "loaded", archive: loaded.value };
};

type StripStampOutcome =
  | { readonly kind: "stripped"; readonly buffer: ArrayBuffer }
  | { readonly kind: "unchanged" }
  | { readonly kind: "unreadable" };

const stripStampOutcome = async (
  docxBuffer: ArrayBuffer | Uint8Array,
): Promise<StripStampOutcome> => {
  const loaded = await loadStampArchive(docxBuffer);
  if (loaded.kind === "unreadable") {
    return { kind: "unreadable" };
  }
  const { archive } = loaded;
  const skipped: StampPartError[] = [];
  const stripResult = await Result.tryPromise({
    try: async () => {
      if (!(await isDocxArchive(archive, skipped))) {
        return false;
      }
      const strippedProperties = await stripCustomProperties(archive, skipped);
      const strippedFooter = await stripStampParagraph(archive, skipped);
      return strippedProperties || strippedFooter;
    },
    catch: (cause) => cause,
  });
  if (Result.isError(stripResult)) {
    const { error } = stripResult;
    if (DocxArchiveError.is(error)) {
      skipped.push(error);
    } else {
      observeFailure(error, {
        sink: partsSkipped,
        ctx: { operation: "strip" },
      });
    }
  }
  reportSkippedParts("strip", skipped);
  if (Result.isError(stripResult)) {
    return { kind: "unreadable" };
  }
  if (!stripResult.value) {
    return { kind: "unchanged" };
  }
  const written = await archive.zip.generate();
  return { kind: "stripped", buffer: written.buffer };
};

/** What a DOCX says about the document it came from. */
type ExtractedStamp = {
  verificationCode: string | null;
  stamp: string | null;
};

const NO_STAMP = {
  verificationCode: null,
  stamp: null,
} as const satisfies ExtractedStamp;

/**
 * Extract stella stamp metadata from a DOCX file.
 * Checks custom properties first (reliable), then falls
 * back to footer bookmark parsing.
 */
export const extractStamp = async (
  docxBuffer: ArrayBuffer,
): Promise<ExtractedStamp> => {
  const loaded = await loadStampArchive(docxBuffer);
  if (loaded.kind === "unreadable") {
    // Malformed or corrupt DOCX; treat as no stamp
    return NO_STAMP;
  }
  const { archive } = loaded;
  const skipped: StampPartError[] = [];
  const stamp =
    (await readPropertyStamp(archive, skipped)) ??
    (await readFooterStamp(archive, skipped));
  reportSkippedParts("extract", skipped);
  return stamp ?? NO_STAMP;
};

/**
 * Remove the document reference from a DOCX.
 *
 * The reference belongs on the way out, not in storage: it names one version,
 * so bytes stored with it would carry the previous version's code forever, and
 * a stamped download re-uploaded as a new document would keep resolving to the
 * document it came from. Every path that stores document bytes runs this first
 * (see `lib/files/stored-document-bytes.ts`).
 *
 * Returns null when the file carried nothing, so an unstamped upload keeps its
 * exact bytes and hash; the rewritten archive otherwise. A corrupt archive
 * yields null rather than an error: the scan and DOCX validation steps own that
 * verdict, and this one must not turn their input away first.
 */
export const stripStamp = async (
  docxBuffer: ArrayBuffer | Uint8Array,
): Promise<ArrayBuffer | null> => {
  const outcome = await stripStampOutcome(docxBuffer);
  return outcome.kind === "stripped" ? outcome.buffer : null;
};

// ── Package Lists ───────────────────────────────────────

type Relationship = {
  id: string;
  type: string;
  target: string;
  targetMode?: "External";
};

/** `part` with `relationship` in place of the one that had its id. */
const withRelationship = (
  part: PackageList | null,
  { id, type, target, targetMode }: Relationship,
): string => {
  const name =
    part === null ? "Relationship" : listItemName(part, "Relationship");
  const element =
    `<${name} Id="${escapeXml(id)}" Type="${escapeXml(type)}"` +
    ` Target="${escapeXml(target)}"` +
    `${targetMode === undefined ? "" : ` TargetMode="${targetMode}"`}/>`;
  if (part === null) {
    return [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      `<Relationships xmlns="${REL_NS}">`,
      `  ${element}`,
      "</Relationships>",
    ].join("\n");
  }
  const { xml, root, items } = part;
  return editPart(xml, [
    ...items.filter((item) => attributeOf(item, "Id") === id).map(removal),
    insertion({ xml, into: root, at: "end", text: `${element}\n` }),
  ]);
};

/** Declare the content type of a part the package did not hold before. */
const declareContentType = async (
  archive: DocxArchive,
  partName: string,
  contentType: string,
): Promise<Result<void, StampPartError>> => {
  const loaded = await loadPackageList(
    archive,
    CONTENT_TYPES_PATH,
    "contentTypes",
  );
  if (Result.isError(loaded)) {
    return loaded;
  }
  const contentTypes = loaded.value;
  if (
    contentTypes === null ||
    contentTypes.items.some(
      (item) => attributeOf(item, "PartName") === partName,
    )
  ) {
    return Result.ok();
  }
  const { xml, root } = contentTypes;
  const element =
    `<${listItemName(contentTypes, "Override")} PartName="${partName}"` +
    ` ContentType="${contentType}"/>`;
  archive.zip.set(
    CONTENT_TYPES_PATH,
    editPart(xml, [
      insertion({ xml, into: root, at: "end", text: `${element}\n` }),
    ]),
  );
  return Result.ok();
};

type RemoveListItemsOptions = {
  path: string;
  list: PackageList | null;
  isRemoved: (item: PartElement) => boolean;
};

const removeListItems = (
  archive: DocxArchive,
  { path, list, isRemoved }: RemoveListItemsOptions,
): void => {
  if (list?.items.some(isRemoved) === true) {
    archive.zip.set(
      path,
      editPart(list.xml, list.items.filter(isRemoved).map(removal)),
    );
  }
};

/** A relationship target in `folder` as a path in the archive. */
const packagePath = (target: string, folder: string): string =>
  target.startsWith("/") ? target.slice(1) : `${folder}${target}`;

// ── Custom Properties ───────────────────────────────────

type StampReference = {
  stamp: string;
  verificationCode: string;
};

const isStampProperty = (property: PartElement): boolean => {
  const propertyName = attributeOf(property, "name");
  return STAMP_PROPERTY_NAMES.some((name) => name === propertyName);
};

const propertyText = (
  { xml, items }: PackageList,
  name: (typeof STAMP_PROPERTY_NAMES)[number],
): string | null => {
  for (const property of items) {
    if (attributeOf(property, "name") !== name) {
      continue;
    }
    const text = partElementText(xml, property, "lpwstr");
    if (text !== null) {
      return text;
    }
  }
  return null;
};

const readPropertyStamp = async (
  archive: DocxArchive,
  skipped: StampPartError[],
): Promise<ExtractedStamp | null> => {
  const properties = openedPart(
    await loadPackageList(archive, CUSTOM_PROPS_PATH, "customProperties"),
    skipped,
  );
  if (properties === null) {
    return null;
  }
  const verificationCode = propertyText(properties, "stella-code");
  const stamp = propertyText(properties, "stella-ref");
  return verificationCode || stamp ? { verificationCode, stamp } : null;
};

const injectCustomProperties = async (
  archive: DocxArchive,
  reference: StampReference,
): Promise<Result<void, StampPartError>> => {
  const loaded = await loadPackageList(
    archive,
    CUSTOM_PROPS_PATH,
    "customProperties",
  );
  if (Result.isError(loaded)) {
    return loaded;
  }
  if (loaded.value !== null) {
    archive.zip.set(
      CUSTOM_PROPS_PATH,
      withStampProperties(loaded.value, reference),
    );
    return Result.ok();
  }

  archive.zip.set(CUSTOM_PROPS_PATH, buildCustomPropertiesXml(reference));
  const declared = await declareContentType(
    archive,
    `/${CUSTOM_PROPS_PATH}`,
    CUSTOM_PROPS_CONTENT_TYPE,
  );
  return Result.isError(declared)
    ? declared
    : await ensureCustomPropsRelationship(archive);
};

const buildCustomPropertiesXml = ({
  stamp,
  verificationCode,
}: StampReference): string =>
  [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<Properties xmlns="${CUSTOM_PROPS_NS}"`,
    `            xmlns:vt="${VT_NS}">`,
    `  <property fmtid="${FMTID}" pid="2"`,
    '            name="stella-ref">',
    `    <vt:lpwstr>${escapeXml(stamp)}</vt:lpwstr>`,
    "  </property>",
    `  <property fmtid="${FMTID}" pid="3"`,
    '            name="stella-code">',
    `    <vt:lpwstr>${escapeXml(verificationCode)}</vt:lpwstr>`,
    "  </property>",
    "</Properties>",
  ].join("\n");

/** The part with this reference, and no earlier one, behind its own values. */
const withStampProperties = (
  properties: PackageList,
  { stamp, verificationCode }: StampReference,
): string => {
  const { xml, root, items } = properties;
  let maxPid = 1;
  for (const item of items) {
    const pid = Number(attributeOf(item, "pid"));
    if (Number.isSafeInteger(pid) && !isStampProperty(item)) {
      maxPid = Math.max(maxPid, pid);
    }
  }
  const property = listItemName(properties, "property");
  const valueNamespace =
    attributeOf(root, "xmlns:vt") === undefined ? ` xmlns:vt="${VT_NS}"` : "";
  const added = [
    { name: "stella-ref", value: stamp },
    { name: "stella-code", value: verificationCode },
  ].map(({ name, value }, index) =>
    [
      `  <${property} fmtid="${FMTID}" pid="${String(maxPid + 1 + index)}"`,
      `            name="${name}">`,
      `    <vt:lpwstr${valueNamespace}>${escapeXml(value)}</vt:lpwstr>`,
      `  </${property}>\n`,
    ].join("\n"),
  );
  return editPart(xml, [
    ...items.filter(isStampProperty).map(removal),
    insertion({ xml, into: root, at: "end", text: added.join("") }),
  ]);
};

const ensureCustomPropsRelationship = async (
  archive: DocxArchive,
): Promise<Result<void, StampPartError>> => {
  const loaded = await loadPackageList(
    archive,
    ROOT_RELS_PATH,
    "relationships",
  );
  if (Result.isError(loaded)) {
    return loaded;
  }
  const relationships = loaded.value;
  const isDeclared = relationships?.items.some(
    (item) => attributeOf(item, "Type") === CUSTOM_PROPS_REL_TYPE,
  );
  if (isDeclared !== true) {
    archive.zip.set(
      ROOT_RELS_PATH,
      withRelationship(relationships, {
        id: "rIdCustomProps",
        type: CUSTOM_PROPS_REL_TYPE,
        target: CUSTOM_PROPS_PATH,
      }),
    );
  }
  return Result.ok();
};

/**
 * Remove the two stella custom properties and leave any the author set. When
 * they were the only ones the part goes too, along with its content-type
 * override and package relationship: Word refuses a package that declares a
 * part it does not contain. Declarations that cannot be read therefore keep
 * the part, without the properties.
 */
const stripCustomProperties = async (
  archive: DocxArchive,
  skipped: StampPartError[],
): Promise<boolean> => {
  const properties = openedPart(
    await loadPackageList(archive, CUSTOM_PROPS_PATH, "customProperties"),
    skipped,
  );
  if (properties?.items.some(isStampProperty) !== true) {
    return false;
  }
  archive.zip.set(
    CUSTOM_PROPS_PATH,
    editPart(
      properties.xml,
      properties.items.filter(isStampProperty).map(removal),
    ),
  );
  if (!properties.items.every(isStampProperty)) {
    return true;
  }

  const contentTypes = await loadPackageList(
    archive,
    CONTENT_TYPES_PATH,
    "contentTypes",
  );
  const relationships = await loadPackageList(
    archive,
    ROOT_RELS_PATH,
    "relationships",
  );
  const declarations = {
    contentTypes: openedPart(contentTypes, skipped),
    relationships: openedPart(relationships, skipped),
  };
  if (Result.isError(contentTypes) || Result.isError(relationships)) {
    return true;
  }
  archive.zip.delete(CUSTOM_PROPS_PATH);
  removeListItems(archive, {
    path: CONTENT_TYPES_PATH,
    list: declarations.contentTypes,
    isRemoved: (item) =>
      attributeOf(item, "PartName") === `/${CUSTOM_PROPS_PATH}`,
  });
  removeListItems(archive, {
    path: ROOT_RELS_PATH,
    list: declarations.relationships,
    isRemoved: (item) =>
      packagePath(attributeOf(item, "Target") ?? "", "") === CUSTOM_PROPS_PATH,
  });
  return true;
};

// ── Footer Reading ──────────────────────────────────────

const isWordElement = (
  { localName, namespace }: ElementKind,
  name: string,
): boolean =>
  localName === name && namespace !== undefined && WORD.has(namespace);

const wordAttributeOf = (
  element: PartElement,
  localName: string,
): string | undefined =>
  namespacedAttributeOf(element, { namespaces: WORD, localName });

const relationshipIdOf = (element: PartElement): string | undefined =>
  namespacedAttributeOf(element, {
    namespaces: RELATIONSHIPS,
    localName: "id",
  });

const namespacesOf = ({ namespace }: PartElement): WordNamespaces =>
  WORD_NAMESPACES.find(({ word }) => word === namespace) ??
  panic("The element is not one of a Word document");

/** Declares the prefixes a stamp is written with, where `place` has others. */
const stampDeclarations = (place: PartElement): string => {
  const { word, relationships } = namespacesOf(place);
  return missingDeclarations(place, { w: word, r: relationships });
};

const FOOTER_ELEMENTS = [
  "ftr",
  "p",
  "bookmarkStart",
  "bookmarkEnd",
  "hyperlink",
  "t",
] as const;

const isStampBookmark = (element: PartElement): boolean => {
  const name = wordAttributeOf(element, "name");
  return (
    isWordElement(element, "bookmarkStart") &&
    name?.startsWith(STAMP_BOOKMARK) === true &&
    STAMP_BOOKMARK_SUFFIX_RE.test(name.slice(STAMP_BOOKMARK.length))
  );
};

const isStampHyperlink = (element: PartElement): boolean =>
  isWordElement(element, "hyperlink") &&
  relationshipIdOf(element) === STAMP_HYPERLINK_REL_ID;

type ElementGroup = {
  owner: PartElement;
  inner: PartElement[];
};

/** Each outermost element `isOwner` accepts, with the elements inside it. */
const groupByOwner = (
  elements: readonly PartElement[],
  isOwner: (element: PartElement) => boolean,
): ElementGroup[] => {
  const groups: ElementGroup[] = [];
  for (const element of elements) {
    const group = groups.at(-1);
    if (group !== undefined && element.start < group.owner.end) {
      group.inner.push(element);
    } else if (isOwner(element)) {
      groups.push({ owner: element, inner: [] });
    }
  }
  return groups;
};

type FooterPart = {
  xml: string;
  root: PartElement;
  elements: readonly PartElement[];
  /** Outermost paragraphs only: a text box holds paragraphs of its own. */
  paragraphs: readonly ElementGroup[];
};

const readFooterPart = (xml: string): FooterPart | null => {
  const elements = readPartElements(xml, (scanned) =>
    FOOTER_ELEMENTS.some((name) => isWordElement(scanned, name)),
  );
  const root = elements?.at(0);
  return elements === null || root === undefined || !isWordElement(root, "ftr")
    ? null
    : {
        xml,
        root,
        elements,
        paragraphs: groupByOwner(elements, (element) =>
          isWordElement(element, "p"),
        ),
      };
};

const hasStamp = ({ inner }: ElementGroup): boolean =>
  inner.some(isStampBookmark);

type TextRange = { start: number; end: number };

const findVerificationCodes = (text: string): TextRange[] => {
  const found: TextRange[] = [];
  let cursor = 0;
  while (true) {
    const start = text.indexOf(VERIFICATION_CODE_PREFIX, cursor);
    if (start === -1) {
      return found;
    }
    cursor = start + VERIFICATION_CODE_PREFIX.length;
    const end = cursor + VERIFICATION_CODE_LENGTH;
    if (isVerificationCode(text.slice(cursor, end))) {
      found.push({ start, end });
      cursor = end;
    }
  }
};

/**
 * Whether a paragraph reads exactly as {@link buildStampParagraph} writes it:
 * the reference, two spaces, then `stl:` and a verification code. The
 * reference is a free-form matter reference, so only its surroundings can be
 * pinned. Any other text means a human edited the line, and stripping then
 * removes their words rather than ours.
 */
const isUntouchedStampLine = (text: string): boolean => {
  const codeStart = text.length - VERIFICATION_CODE_LENGTH;
  const separator = `  ${VERIFICATION_CODE_PREFIX}`;
  const reference = text.slice(0, Math.max(0, codeStart - separator.length));
  return (
    reference !== "" &&
    reference === reference.trim() &&
    !LINE_BREAK_RE.test(reference) &&
    text.slice(reference.length, codeStart) === separator &&
    isVerificationCode(text.slice(codeStart))
  );
};

const contentOf = (xml: string, element: PartElement): string =>
  xml.slice(element.contentStart, element.contentEnd);

const isText = (element: PartElement): boolean => isWordElement(element, "t");

/**
 * Every verification code in a stella hyperlink's run text, including when
 * Word split one across runs. Restricting this to the machine-owned hyperlink
 * preserves valid-looking `stl:` text the author may have added elsewhere in
 * the edited paragraph.
 */
const verificationCodeRemovals = (
  xml: string,
  runs: readonly PartElement[],
): PartEdit[] => {
  const codes = findVerificationCodes(
    runs.map((run) => contentOf(xml, run)).join(""),
  );
  const edits: PartEdit[] = [];
  let runStart = 0;
  let next = 0;
  for (const run of runs) {
    const runEnd = runStart + run.contentEnd - run.contentStart;
    while (true) {
      const code = codes[next];
      if (code === undefined || code.start >= runEnd) {
        break;
      }
      const start = Math.max(code.start, runStart);
      const end = Math.min(code.end, runEnd);
      if (start < end) {
        const offset = run.contentStart - runStart;
        edits.push({ start: offset + start, end: offset + end, text: "" });
      }
      if (code.end > runEnd) {
        break;
      }
      next += 1;
    }
    runStart = runEnd;
  }
  return edits;
};

/**
 * Remove an untouched stella line wholesale. Once the author edits the line,
 * keep its words but remove the bookmark, hyperlink, and verification code
 * that would make the stored file resolve back to the source document.
 */
const stampRemovals = (
  xml: string,
  { owner, inner }: ElementGroup,
): PartEdit[] => {
  const text = inner
    .filter(isText)
    .map((run) => contentOf(xml, run))
    .join("");
  const holdsParagraphs = inner.some((element) => isWordElement(element, "p"));
  if (!holdsParagraphs && isUntouchedStampLine(text)) {
    return [removal(owner)];
  }

  const bookmarks = inner.filter(isStampBookmark);
  const bookmarkIds = new Set(
    bookmarks.map((bookmark) => wordAttributeOf(bookmark, "id")),
  );
  const bookmarkEnds = inner.filter(
    (element) =>
      isWordElement(element, "bookmarkEnd") &&
      bookmarkIds.has(wordAttributeOf(element, "id")),
  );
  return [
    ...[...bookmarks, ...bookmarkEnds].map(removal),
    ...inner
      .filter(isStampHyperlink)
      .flatMap(({ start, contentStart, contentEnd, end }) => [
        { start, end: contentStart, text: "" },
        { start: contentEnd, end, text: "" },
      ]),
    ...groupByOwner(inner, isStampHyperlink).flatMap((hyperlink) =>
      verificationCodeRemovals(xml, hyperlink.inner.filter(isText)),
    ),
  ];
};

// ── Footer Removal ──────────────────────────────────────

const footerRelsPathFor = (footerPath: string): string =>
  `word/_rels/${footerPath.replace(STRIP_PATH_RE, () => "")}.rels`;

/** Remove or sanitize every stella-owned paragraph in one footer part. */
const stripStampParagraphsFromFooter = ({
  xml,
  root,
  paragraphs,
}: FooterPart): string => {
  const edits = paragraphs
    .filter(hasStamp)
    .flatMap((paragraph) => stampRemovals(xml, paragraph));
  if (edits.length === 0) {
    return xml;
  }
  // A footer Word writes always holds a paragraph; keep one when ours was the
  // last.
  const removed = new Set(edits.map(({ start }) => start));
  if (paragraphs.every(({ owner }) => removed.has(owner.start))) {
    edits.push(insertion({ xml, into: root, at: "end", text: "<w:p/>\n" }));
  }
  return editPart(xml, edits);
};

const stripStampParagraph = async (
  archive: DocxArchive,
  skipped: StampPartError[],
): Promise<boolean> => {
  const footerPaths = archive.zip
    .paths()
    .filter((path) => FOOTER_FILE_RE.test(path));

  let stripped = false;
  for (const path of footerPaths) {
    const footerXml = await archive.readEntryString(path);
    if (!footerXml?.includes(STAMP_BOOKMARK)) {
      continue;
    }
    const footer = readFooterPart(footerXml);
    if (footer === null) {
      skipped.push(unreadablePart("footer"));
      continue;
    }
    const rewrittenFooter = stripStampParagraphsFromFooter(footer);
    if (rewrittenFooter === footerXml) {
      continue;
    }

    archive.zip.set(path, rewrittenFooter);
    const relsPath = footerRelsPathFor(path);
    removeListItems(archive, {
      path: relsPath,
      list: openedPart(
        await loadPackageList(archive, relsPath, "relationships"),
        skipped,
      ),
      isRemoved: (item) => attributeOf(item, "Id") === STAMP_HYPERLINK_REL_ID,
    });
    stripped = true;
  }

  return stripped;
};

// ── Footer Injection ────────────────────────────────────

type StampParagraphOptions = StampReference & {
  bookmarkId: string;
  declarations: string;
};

const buildStampParagraph = ({
  stamp,
  verificationCode,
  bookmarkId,
  declarations,
}: StampParagraphOptions): string =>
  [
    `<w:p${declarations}>`,
    '  <w:pPr><w:jc w:val="right"/></w:pPr>',
    `  <w:bookmarkStart w:id="${bookmarkId}"`,
    `    w:name="${STAMP_BOOKMARK}_${bookmarkId}"/>`,
    "  <w:r>",
    "    <w:rPr>",
    '      <w:color w:val="999999"/>',
    '      <w:sz w:val="14"/>',
    '      <w:szCs w:val="14"/>',
    "    </w:rPr>",
    `    <w:t xml:space="preserve">${escapeXml(stamp)}  </w:t>`,
    "  </w:r>",
    `  <w:hyperlink r:id="${STAMP_HYPERLINK_REL_ID}">`,
    "    <w:r>",
    "      <w:rPr>",
    '        <w:color w:val="999999"/>',
    '        <w:sz w:val="14"/>',
    '        <w:szCs w:val="14"/>',
    "      </w:rPr>",
    `      <w:t>stl:${escapeXml(verificationCode)}</w:t>`,
    "    </w:r>",
    "  </w:hyperlink>",
    `  <w:bookmarkEnd w:id="${bookmarkId}"/>`,
    "</w:p>",
  ].join("\n");

const isSectionElement = (scanned: ElementKind): boolean =>
  isWordElement(scanned, "sectPr") || isWordElement(scanned, "footerReference");

/**
 * The sections of a document with the footers they name, or the body when it
 * has no section: the only places a footer reference is read from or added to.
 */
const readDocumentElements = (xml: string): readonly PartElement[] | null => {
  const sections = readContainerElements({
    xml,
    container: { namespaces: WORD, localName: "sectPr" },
    keep: isSectionElement,
  });
  return sections !== null && sections.length > 0
    ? sections
    : readPartElements(
        xml,
        (scanned) =>
          isSectionElement(scanned) || isWordElement(scanned, "body"),
      );
};

/** The visible stamp line, its code, and where the code links to. */
type StampFooterContent = StampReference & {
  verifyUrl: string;
};

type DocumentPart = {
  xml: string;
  elements: readonly PartElement[];
  /** The first section, else the body: what a new footer is declared in. */
  place: PartElement;
  relationships: PackageList | null;
};

const injectFooter = async (
  archive: DocxArchive,
  content: StampFooterContent,
): Promise<Result<void, StampPartError>> => {
  const xml = await archive.readEntryString(DOCUMENT_PATH);
  if (!xml) {
    return Result.ok();
  }
  const elements = readDocumentElements(xml);
  const place =
    elements?.find((element) => isWordElement(element, "sectPr")) ??
    elements?.at(0);
  if (elements === null || place === undefined) {
    return Result.err(unreadablePart("document"));
  }
  const relationships = await loadPackageList(
    archive,
    DOCUMENT_RELS_PATH,
    "relationships",
  );
  if (Result.isError(relationships)) {
    return relationships;
  }
  const document = {
    xml,
    elements,
    place,
    relationships: relationships.value,
  };

  const footerPaths = findExistingFooters(document);
  if (footerPaths.length > LIMITS.docxStampFooterPartsMax) {
    return Result.err(
      new DocxStampError({
        message:
          `DOCX references ${String(footerPaths.length)} distinct footer parts ` +
          `(max ${String(LIMITS.docxStampFooterPartsMax)})`,
        reason: "too-many-footer-parts",
      }),
    );
  }

  const footers: LoadedFooter[] = [];
  for (const path of footerPaths) {
    const footerXml = await archive.readEntryString(path);
    if (footerXml !== null) {
      footers.push({ path, xml: footerXml });
    }
  }
  if (footers.length === 0) {
    return await createNewFooter(archive, { document, content });
  }

  let bookmarkId = findNextBookmarkId([
    xml,
    ...footers.map((footer) => footer.xml),
  ]);
  for (const footer of footers) {
    const updated = await updateExistingFooter(archive, {
      footer,
      content,
      bookmarkId: String(bookmarkId),
    });
    if (Result.isError(updated)) {
      return updated;
    }
    bookmarkId += 1;
  }
  return Result.ok();
};

type LoadedFooter = {
  path: string;
  xml: string;
};

/**
 * Find every footer part a section references, deduplicating parts shared by
 * multiple sections or page variants. A relationship without a reference is
 * used only as a fallback for the malformed packages the previous behavior
 * tolerated.
 */
const findExistingFooters = ({
  elements,
  relationships,
}: DocumentPart): string[] => {
  if (relationships === null) {
    return [];
  }
  const paths = new Map<string, string>();
  for (const item of relationships.items) {
    const id = attributeOf(item, "Id");
    const target = attributeOf(item, "Target");
    if (id && target && attributeOf(item, "Type")?.endsWith("/footer")) {
      paths.set(
        id,
        target.startsWith("word/") ? target : packagePath(target, "word/"),
      );
    }
  }

  const referenced = new Set<string>();
  for (const element of elements) {
    const path = isWordElement(element, "footerReference")
      ? paths.get(relationshipIdOf(element) ?? "")
      : undefined;
    if (path !== undefined) {
      referenced.add(path);
    }
  }
  return referenced.size > 0
    ? [...referenced]
    : [...paths.values()].slice(0, 1);
};

const updateExistingFooter = async (
  archive: DocxArchive,
  {
    footer,
    content,
    bookmarkId,
  }: {
    footer: LoadedFooter;
    content: StampFooterContent;
    bookmarkId: string;
  },
): Promise<Result<void, StampPartError>> => {
  const relsPath = footerRelsPathFor(footer.path);
  const relationships = await loadPackageList(
    archive,
    relsPath,
    "relationships",
  );
  if (Result.isError(relationships)) {
    return relationships;
  }
  const part = readFooterPart(footer.xml);
  if (part === null) {
    return Result.err(unreadablePart("footer"));
  }

  archive.zip.set(
    relsPath,
    withRelationship(
      relationships.value,
      verificationRelationship(content.verifyUrl, namespacesOf(part.root)),
    ),
  );
  archive.zip.set(
    footer.path,
    withStampParagraph(
      part,
      buildStampParagraph({
        ...content,
        bookmarkId,
        declarations: stampDeclarations(part.root),
      }),
    ),
  );
  return Result.ok();
};

/** The footer with this line in place of an earlier one, else at its end. */
const withStampParagraph = (
  { xml, root, paragraphs }: FooterPart,
  stampParagraph: string,
): string => {
  const stamped = paragraphs.filter(hasStamp);
  const last = stamped.pop();
  if (last === undefined) {
    return editPart(xml, [
      insertion({ xml, into: root, at: "end", text: `${stampParagraph}\n` }),
    ]);
  }
  return editPart(xml, [
    ...stamped.flatMap((paragraph) => stampRemovals(xml, paragraph)),
    { ...removal(last.owner), text: stampParagraph },
  ]);
};

const verificationRelationship = (
  verifyUrl: string,
  { relationships }: WordNamespaces,
): Relationship => ({
  id: STAMP_HYPERLINK_REL_ID,
  type: `${relationships}/hyperlink`,
  target: verifyUrl,
  targetMode: "External",
});

const createNewFooter = async (
  archive: DocxArchive,
  {
    document,
    content,
  }: { document: DocumentPart; content: StampFooterContent },
): Promise<Result<void, StampPartError>> => {
  const footerFileName = findAvailableFooterName(archive);
  const footerPath = `word/${footerFileName}`;
  const footerRId = "rId_stella_footer";
  const namespaces = namespacesOf(document.place);

  // Derive bookmark ID from the document body to avoid
  // collisions with existing w:id values across the package
  const bookmarkId = String(findNextBookmarkId([document.xml]));
  const footerXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<w:ftr xmlns:w="${namespaces.word}" xmlns:r="${namespaces.relationships}">`,
    buildStampParagraph({ ...content, bookmarkId, declarations: "" }),
    "</w:ftr>",
  ].join("\n");
  archive.zip.set(footerPath, footerXml);
  archive.zip.set(
    footerRelsPathFor(footerPath),
    withRelationship(
      null,
      verificationRelationship(content.verifyUrl, namespaces),
    ),
  );
  archive.zip.set(
    DOCUMENT_RELS_PATH,
    withRelationship(document.relationships, {
      id: footerRId,
      type: `${namespaces.relationships}/footer`,
      target: footerFileName,
    }),
  );
  archive.zip.set(DOCUMENT_PATH, withFooterReference(document, footerRId));
  return await declareContentType(
    archive,
    `/${footerPath}`,
    FOOTER_CONTENT_TYPE,
  );
};

// ── Footer Helpers ──────────────────────────────────────

const findAvailableFooterName = (archive: DocxArchive): string => {
  let n = 1;
  while (archive.zip.entry(`word/footer${n}.xml`)) {
    n++;
  }
  return `footer${n}.xml`;
};

const findNextBookmarkId = (xmlParts: Iterable<string>): number => {
  let max = -1;
  for (const xml of xmlParts) {
    for (const match of xml.matchAll(WID_RE)) {
      max = Math.max(max, Number.parseInt(match.groups?.["id"] ?? "0", 10));
    }
  }
  return max + 1;
};

const withFooterReference = (
  { xml, place }: DocumentPart,
  footerRId: string,
): string => {
  const declarations = stampDeclarations(place);
  return editPart(xml, [
    isWordElement(place, "sectPr")
      ? insertion({
          xml,
          into: place,
          at: "start",
          text: `\n    <w:footerReference${declarations} w:type="default" r:id="${footerRId}"/>`,
        })
      : insertion({
          xml,
          into: place,
          at: "end",
          text: `<w:sectPr${declarations}><w:footerReference w:type="default" r:id="${footerRId}"/></w:sectPr>\n`,
        }),
  ]);
};

// ── Footer Extraction (fallback) ────────────────────────

const readFooterStamp = async (
  archive: DocxArchive,
  skipped: StampPartError[],
): Promise<ExtractedStamp | null> => {
  const footerFiles = archive.zip
    .paths()
    .filter((path) => FOOTER_FILE_RE.test(path));

  for (const path of footerFiles) {
    const xml = await archive.readEntryString(path);
    if (!xml?.includes(STAMP_BOOKMARK)) {
      continue;
    }
    const footer = readFooterPart(xml);
    if (footer === null) {
      skipped.push(unreadablePart("footer"));
      continue;
    }
    const stamp = bookmarkStamp(footer);
    if (stamp !== null) {
      return stamp;
    }
  }
  return null;
};

/** Read "2026/001/015.v3  stl:kx8mq2n4p3" between the stamp's bookmarks. */
const bookmarkStamp = ({
  xml,
  elements,
}: FooterPart): ExtractedStamp | null => {
  const start = elements.findIndex(isStampBookmark);
  const end = elements.findIndex(
    (element, index) => index > start && isWordElement(element, "bookmarkEnd"),
  );
  if (start === -1 || end === -1) {
    return null;
  }

  const text = elements
    .slice(start, end)
    .filter(isText)
    .map((run) => partElementText(xml, run))
    .join("")
    .trim();
  if (text === "") {
    return null;
  }
  const code = findVerificationCodes(text).at(0);
  return {
    verificationCode:
      code === undefined
        ? null
        : text.slice(code.start + VERIFICATION_CODE_PREFIX.length, code.end),
    stamp: withoutVerificationCode(text) || null,
  };
};

/** The reference before a trailing code, which may have lost its end. */
const withoutVerificationCode = (text: string): string => {
  const prefixStart = text.lastIndexOf(VERIFICATION_CODE_PREFIX);
  if (prefixStart === -1) {
    return text;
  }
  const code = text.slice(prefixStart + VERIFICATION_CODE_PREFIX.length);
  return code !== "" &&
    [...code].every((character) => VERIFICATION_CODE_CHARACTERS.has(character))
    ? text.slice(0, prefixStart).trim()
    : text;
};

// ── XML Utilities ───────────────────────────────────────

const escapeXml = (str: string): string =>
  str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
