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
  DOCUMENT_REFERENCE_MAX_LENGTH,
  isVerificationCode,
  VERIFICATION_CODE_ALPHABET,
  VERIFICATION_CODE_LENGTH,
} from "@stll/api-contract";
import { pushEach } from "@stll/collections";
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
const STRICT_CUSTOM_PROPS_NS =
  "http://purl.oclc.org/ooxml/officeDocument/customProperties";
const STRICT_VT_NS = "http://purl.oclc.org/ooxml/officeDocument/docPropsVTypes";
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

/** A number in a bookmark's tag: the one it has, or one ours is named by. */
const BOOKMARK_NUMBER_RE =
  /(?:[\s:]id\s*=\s*["']\+?|stella_dms_ref_)(?<id>\d+)/gu;
/** What follows {@link STAMP_BOOKMARK} in the name of a stamp's bookmark. */
const STAMP_BOOKMARK_SUFFIX_RE = /^(?:_\d+)?$/u;
const FOOTER_FILE_RE = /^word\/footer\d+\.xml$/u;
const WHITESPACE_RE = /\s/u;
/** One token that ends as every reference does: see `toDocumentReference`. */
const REFERENCE_TOKEN_RE = /^[^\s\uFFFC]+\/\d+\.v\d+$/u;
/** Among text runs, what is no text (a field, a picture): never ours. */
const OBJECT_TEXT = "\uFFFC";
/** Among text runs, where a paragraph or a line begins or ends. */
const LINE_END = "\u2028";
const VERIFY_PATH = "/verify/";

const VERIFICATION_CODE_PREFIX = "stl:";
const VERIFICATION_CODE_CHARACTERS: ReadonlySet<string> = new Set(
  VERIFICATION_CODE_ALPHABET,
);

export class DocxStampError extends TaggedError("DocxStampError")<{
  message: string;
  reason: "unreadable-part" | "part-too-large" | "too-many-footer-parts";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

// ── Public API ──────────────────────────────────────────

export const isStampableDocx = (mimeType: string, sizeBytes: number): boolean =>
  DOCX_MIME_TYPES.has(mimeType) && sizeBytes <= LIMITS.docxStampMaxBytes;

type StampPart = PackageListKind | "document" | "footer";

const unreadablePart = (part: StampPart): DocxStampError =>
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
  operation: "extract" | "inject" | "strip",
  skipped: readonly StampPartError[],
): void => {
  const byReason = new Map<
    StampPartError["reason"],
    { error: StampPartError; count: number }
  >();
  for (const error of skipped) {
    const seen = byReason.get(error.reason);
    if (seen === undefined) {
      byReason.set(error.reason, { error, count: 1 });
    } else {
      seen.count += 1;
    }
  }
  for (const [reason, { error, count }] of byReason) {
    observeFailure(classifyFailure(error, "request_invalid"), {
      sink: partsSkipped,
      ctx: { operation, phase: reason },
      measures: { skippedParts: count },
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

/** What the parts one step opens may hold together. */
type ByteBudget = { left: number };

const partBudget = (): ByteBudget => ({
  left: LIMITS.docxStampPackagePartMaxBytes,
});
/** For the footers of one operation, with their relationships. */
const footersBudget = (): ByteBudget => ({
  left: LIMITS.docxStampFootersMaxBytes,
});

const spend = (
  budget: ByteBudget,
  bytes: number,
  part: StampPart,
): Result<void, DocxStampError> => {
  if (bytes > budget.left) {
    return Result.err(
      new DocxStampError({
        message: `The ${part} part of the DOCX exceeds its size limit`,
        reason: "part-too-large",
      }),
    );
  }
  budget.left -= bytes;
  return Result.ok();
};

type PackagePart = {
  path: string;
  part: StampPart;
  budget: ByteBudget;
};

/** A part's text, or null when it is absent. One too long is not inflated. */
const readPart = async (
  archive: DocxArchive,
  { path, part, budget }: PackagePart,
): Promise<Result<string | null, StampPartError>> => {
  const spent = spend(budget, archive.zip.entry(path)?.size ?? 0, part);
  return Result.isError(spent)
    ? spent
    : Result.ok(await archive.readEntryString(path));
};

/** Write a part, unless it would be too long to be read again. */
const writePart = (
  archive: DocxArchive,
  { path, part, budget }: PackagePart,
  xml: string,
): Result<void, StampPartError> => {
  const spent = spend(budget, Buffer.byteLength(xml), part);
  if (!Result.isError(spent)) {
    archive.zip.set(path, xml);
  }
  return spent;
};

/** The list a package part holds, or null when the part is absent or empty. */
const loadPackageList = async (
  archive: DocxArchive,
  path: string,
  kind: PackageListKind,
  budget: ByteBudget = partBudget(),
): Promise<Result<PackageList | null, StampPartError>> => {
  const xml = await readPart(archive, { path, part: kind, budget });
  if (Result.isError(xml)) {
    return xml;
  }
  if (!xml.value) {
    return Result.ok(null);
  }
  const list = readPackageList(xml.value, PACKAGE_LISTS[kind]);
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
 * archive, and with `DocxStampError` when a part the reference is written to
 * is not XML or exceeds its limit.
 */
export const injectStamp = async (
  docxBuffer: ArrayBuffer,
  stamp: string,
  verificationCode: string,
  frontendUrl: string,
): Promise<ArrayBuffer> => {
  const archive = await loadDocxArchive(docxBuffer);

  const injected = await Result.gen(async function* () {
    const earlierReference = yield* Result.await(
      injectCustomProperties(archive, { stamp, verificationCode }),
    );
    yield* Result.await(
      injectFooter(archive, {
        stamp,
        verificationCode,
        verifyUrl: `${frontendUrl}${VERIFY_PATH}${verificationCode}`,
        earlierReference,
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
      const properties = openedPart(
        await loadPackageList(archive, CUSTOM_PROPS_PATH, "customProperties"),
        skipped,
      );
      const reference = properties === null ? null : namedReference(properties);
      const strippedProperties =
        properties !== null &&
        (await stripCustomProperties(archive, { properties, skipped }));
      const strippedFooter = await stripFooters(archive, {
        paths: footerPaths(
          archive,
          openedPart(
            await loadPackageList(archive, DOCUMENT_RELS_PATH, "relationships"),
            skipped,
          ),
        ),
        budget: footersBudget(),
        reference,
        skipped,
      });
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

/** `part` with `relationship` in place of its namesake and the `unused` ones. */
const withRelationship = (
  part: PackageList | null,
  { id, type, target, targetMode }: Relationship,
  unused: ReadonlySet<string> = new Set(),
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
    ...items
      .filter((item) => {
        const itemId = attributeOf(item, "Id");
        return itemId === id || (itemId !== undefined && unused.has(itemId));
      })
      .map(removal),
    insertion({ xml, into: root, at: "end", text: element }),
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
  return writePart(
    archive,
    { path: CONTENT_TYPES_PATH, part: "contentTypes", budget: partBudget() },
    editPart(xml, [
      insertion({ xml, into: root, at: "end", text: `${element}\n` }),
    ]),
  );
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

/** A relationship target as a path in the archive, from the part's folder. */
const packagePath = (target: string, folder: string): string => {
  const segments: string[] = [];
  const path = target.startsWith("/") ? target : `${folder}${target}`;
  for (const segment of path.split("/")) {
    if (segment === "..") {
      segments.pop();
    } else if (segment !== "" && segment !== ".") {
      segments.push(segment);
    }
  }
  return segments.join("/");
};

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

/**
 * The reference of the file's stamp, as its properties name it. A longer value
 * than a version can carry is not one of ours; a character there is up to two
 * units here.
 */
const namedReference = (properties: PackageList): string | null => {
  const reference = propertyText(properties, "stella-ref")?.trim() ?? "";
  return reference === "" ||
    reference.length > 2 * DOCUMENT_REFERENCE_MAX_LENGTH
    ? null
    : reference;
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

/** Write the properties, and answer the reference they had before. */
const injectCustomProperties = async (
  archive: DocxArchive,
  reference: StampReference,
): Promise<Result<string | null, StampPartError>> => {
  const loaded = await loadPackageList(
    archive,
    CUSTOM_PROPS_PATH,
    "customProperties",
  );
  if (Result.isError(loaded)) {
    return loaded;
  }
  if (loaded.value !== null) {
    const earlierReference = namedReference(loaded.value);
    return writePart(
      archive,
      {
        path: CUSTOM_PROPS_PATH,
        part: "customProperties",
        budget: partBudget(),
      },
      withStampProperties(loaded.value, reference),
    ).map(() => earlierReference);
  }

  archive.zip.set(CUSTOM_PROPS_PATH, buildCustomPropertiesXml(reference));
  const declared = await declareContentType(
    archive,
    `/${CUSTOM_PROPS_PATH}`,
    CUSTOM_PROPS_CONTENT_TYPE,
  );
  return Result.isError(declared)
    ? declared
    : (await ensureCustomPropsRelationship(archive)).map(() => null);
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
  const valueNamespace = missingDeclarations(root, {
    vt: root.namespace === STRICT_CUSTOM_PROPS_NS ? STRICT_VT_NS : VT_NS,
  });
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
  return isDeclared === true
    ? Result.ok()
    : writePart(
        archive,
        { path: ROOT_RELS_PATH, part: "relationships", budget: partBudget() },
        withRelationship(relationships, {
          id: "rIdCustomProps",
          type: CUSTOM_PROPS_REL_TYPE,
          target: CUSTOM_PROPS_PATH,
        }),
      );
};

type StripCustomPropertiesOptions = {
  properties: PackageList;
  skipped: StampPartError[];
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
  { properties, skipped }: StripCustomPropertiesOptions,
): Promise<boolean> => {
  if (!properties.items.some(isStampProperty)) {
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

const isOneOf = (element: PartElement, names: readonly string[]): boolean =>
  names.some((name) => isWordElement(element, name));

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

const isStampBookmark = (element: PartElement): boolean => {
  const name = wordAttributeOf(element, "name");
  return (
    isWordElement(element, "bookmarkStart") &&
    name?.startsWith(STAMP_BOOKMARK) === true &&
    STAMP_BOOKMARK_SUFFIX_RE.test(name.slice(STAMP_BOOKMARK.length))
  );
};

/** An element with the one that holds it; null for the footer itself. */
type FooterNode = {
  element: PartElement;
  parent: FooterNode | null;
};

const footerNodes = (elements: readonly PartElement[]): FooterNode[] => {
  const open: FooterNode[] = [];
  return elements.map((element) => {
    while ((open.at(-1)?.element.end ?? Infinity) <= element.start) {
      open.pop();
    }
    const node = { element, parent: open.at(-1) ?? null };
    open.push(node);
    return node;
  });
};

/** A place in what a footer reads. */
type TextPiece = { start: number } & (
  | { element: PartElement; mark: null }
  /** What stands for a tab, or with no element for what is no text. */
  | { element: PartElement | null; mark: string }
);

/**
 * What a node is in the text; null when it only wraps or describes it. In a
 * run, and beside the runs of a paragraph when it is not Word's own, anything
 * this does not know is content.
 */
const textPieceOf = ({ element, parent }: FooterNode): TextPiece | null => {
  const { start } = element;
  if (isWordElement(element, "t")) {
    return { start, element, mark: null };
  }
  if (isOneOf(element, ["p", "br", "cr"])) {
    return { start, element: null, mark: LINE_END };
  }
  const isInRun = parent !== null && isWordElement(parent.element, "r");
  if (isInRun && isWordElement(element, "tab")) {
    return { start, element, mark: "\t" };
  }
  const isForeign =
    parent !== null &&
    isWordElement(parent.element, "p") &&
    element.namespace !== parent.element.namespace;
  return isWordElement(element, "fldSimple") ||
    isForeign ||
    (isInRun && !isOneOf(element, TEXT_PROPERTIES))
    ? { start, element: null, mark: OBJECT_TEXT }
    : null;
};

const textPieces = (nodes: readonly FooterNode[]): TextPiece[] => {
  const pieces: TextPiece[] = [];
  const open: PartElement[] = [];
  for (const node of nodes) {
    const { element } = node;
    // Text goes on behind a paragraph that a text box holds.
    let last = open.at(-1);
    while (last !== undefined && last.end <= element.start) {
      pieces.push({ start: last.end, element: null, mark: LINE_END });
      open.pop();
      last = open.at(-1);
    }
    const piece = textPieceOf(node);
    if (piece !== null) {
      pieces.push(piece);
    }
    if (isWordElement(element, "p")) {
      open.push(element);
    }
  }
  return pieces;
};

type FooterPart = {
  xml: string;
  root: PartElement;
  /** Everything inside the root, in document order. */
  elements: readonly PartElement[];
  nodes: readonly FooterNode[];
  /** What the footer reads, in document order. */
  pieces: readonly TextPiece[];
};

const readFooterPart = (xml: string): Result<FooterPart, StampPartError> => {
  const all = readPartElements(xml, () => true);
  if (all === null) {
    return Result.err(unreadablePart("footer"));
  }
  const [root, ...elements] = all;
  if (root === undefined || !isWordElement(root, "ftr")) {
    return Result.err(unreadablePart("footer"));
  }
  const nodes = footerNodes(elements);
  return Result.ok({ xml, root, elements, nodes, pieces: textPieces(nodes) });
};

type FooterFile = {
  path: string;
  footer: FooterPart;
};

/** The footer parts the document's relationships name, by relationship id. */
const relatedFooterPaths = (
  archive: DocxArchive,
  relationships: PackageList | null,
): Map<string, string> => {
  const paths = new Map<string, string>();
  for (const item of relationships === null ? [] : relationships.items) {
    const id = attributeOf(item, "Id");
    const target = attributeOf(item, "Target");
    if (!id || !target || !attributeOf(item, "Type")?.endsWith("/footer")) {
      continue;
    }
    // Some packages write the target from the root without its slash.
    const path = [packagePath(target, "word/"), packagePath(target, "")].find(
      (candidate) => archive.zip.has(candidate),
    );
    if (path !== undefined) {
      paths.set(id, path);
    }
  }
  return paths;
};

/**
 * Every footer of a package: the ones a stamp is written to are among them,
 * so what reads or removes a stamp finds it. A part no relationship names can
 * hold one an editor left behind.
 */
const footerPaths = (
  archive: DocxArchive,
  relationships: PackageList | null,
): ReadonlySet<string> =>
  new Set([
    ...relatedFooterPaths(archive, relationships).values(),
    ...archive.zip.paths().filter((path) => FOOTER_FILE_RE.test(path)),
  ]);

type StampedFootersOptions = {
  paths: Iterable<string>;
  budget: ByteBudget;
  skipped: StampPartError[];
};

/** @yields Each footer a stamp's bookmark is in, read when it is asked for. */
const stampedFooters = async function* (
  archive: DocxArchive,
  { paths, budget, skipped }: StampedFootersOptions,
): AsyncGenerator<FooterFile, void> {
  // Apart from `budget`, so that footers without a stamp use up none of it.
  const searched: ByteBudget = { left: LIMITS.docxStampSearchedPartsMaxBytes };
  for (const path of paths) {
    // Looked through first: only a footer with a stamp is parsed.
    const parsable = spend(
      { left: budget.left },
      archive.zip.entry(path)?.size ?? 0,
      "footer",
    );
    const xml = openedPart(
      Result.isError(parsable)
        ? parsable
        : await readPart(archive, { path, part: "footer", budget: searched }),
      skipped,
    );
    if (xml?.includes(STAMP_BOOKMARK) !== true) {
      continue;
    }
    const footer = openedPart(
      spend(budget, Buffer.byteLength(xml), "footer").andThen(() =>
        readFooterPart(xml),
      ),
      skipped,
    );
    if (footer !== null) {
      yield { path, footer };
    }
  }
};

type TextRange = { start: number; end: number };

type FooterStamps = {
  /** The bookmarks of the stamps, starts and ends. */
  bookmarks: ReadonlySet<PartElement>;
  /** What they enclose, wherever they stand; ranges that meet are one. */
  regions: readonly TextRange[];
};

const findStamps = ({ elements }: FooterPart): FooterStamps => {
  const bookmarks = new Set<PartElement>();
  const enclosed: TextRange[] = [];
  const nextEnd = new Map<string | undefined, PartElement>();
  for (const element of elements.toReversed()) {
    const id = wordAttributeOf(element, "id");
    if (isWordElement(element, "bookmarkEnd")) {
      nextEnd.set(id, element);
    } else if (isWordElement(element, "bookmarkStart")) {
      // An end belongs to the start before it, also when two share a number.
      const end = nextEnd.get(id);
      nextEnd.delete(id);
      if (isStampBookmark(element)) {
        bookmarks.add(element);
        if (end !== undefined) {
          bookmarks.add(end);
          enclosed.push({ start: element.end, end: end.start });
        }
      }
    }
  }
  const regions: TextRange[] = [];
  for (const { start, end } of enclosed.toSorted((a, b) => a.start - b.start)) {
    const last = regions.at(-1);
    if (last !== undefined && start <= last.end) {
      last.end = Math.max(last.end, end);
    } else {
      regions.push({ start, end });
    }
  }
  return { bookmarks, regions };
};

/** The elements that begin in each of `ranges`, which do not overlap. */
const elementsIn = <T extends { readonly start: number }>(
  elements: readonly T[],
  ranges: readonly TextRange[],
): T[][] => {
  const found = ranges.map((): T[] => []);
  let index = 0;
  for (const element of elements) {
    let range = ranges[index];
    while (range !== undefined && range.end <= element.start) {
      index += 1;
      range = ranges[index];
    }
    if (range !== undefined && range.start <= element.start) {
      found[index]?.push(element);
    }
  }
  return found;
};

type TextRun = {
  /** Null for what is no text of its own. */
  element: PartElement | null;
  text: string;
};

/** The text runs in each of `ranges`. */
const textRunsIn = (
  { xml, pieces }: FooterPart,
  ranges: readonly TextRange[],
): TextRun[][] =>
  elementsIn(pieces, ranges).map((inRange) =>
    inRange.flatMap(({ element, mark }) => {
      if (mark !== null) {
        return [{ element, text: mark }];
      }
      const text = partElementText(xml, element);
      return text === null ? [] : [{ element, text }];
    }),
  );

const joinedText = (runs: readonly TextRun[]): string =>
  runs.map(({ text }) => text).join("");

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

const lastLineOf = (text: string): string =>
  text.slice(text.lastIndexOf(LINE_END) + 1).trim();

/**
 * The lines of a file that no longer names its reference: a single token in
 * the form of one, then the code, however an editor split or spaced them. A
 * word or a field before it in its line may be a person's, so that is none.
 */
const findUnnamedLines = (
  text: string,
  codes: readonly TextRange[],
): TextRange[] => {
  const lines: TextRange[] = [];
  let cursor = 0;
  for (const { start: codeStart, end } of codes) {
    const before = text.slice(cursor, codeStart).trimEnd();
    const token = lastLineOf(before);
    if (
      token.length <= 2 * DOCUMENT_REFERENCE_MAX_LENGTH &&
      REFERENCE_TOKEN_RE.test(token)
    ) {
      lines.push({ start: cursor + before.length - token.length, end });
    }
    cursor = end;
  }
  return lines;
};

/**
 * Where the text between a stamp's bookmarks is ours, in ranges that do not
 * overlap. A person types there too: Word takes what is written at the start
 * of the line into the bookmark.
 */
const findStampLines = (
  runs: readonly TextRun[],
  reference: string | null,
): TextRange[] => {
  const text = joinedText(runs);
  const codes = findVerificationCodes(text);
  const lines: TextRange[] = [];
  if (reference !== null) {
    let lineEnd = 0;
    for (const { start: codeStart, end } of codes) {
      let referenceEnd = codeStart;
      while (WHITESPACE_RE.test(text[referenceEnd - 1] ?? "")) {
        referenceEnd -= 1;
      }
      const start = referenceEnd - reference.length;
      if (start >= lineEnd && text.startsWith(reference, start)) {
        lines.push({ start, end });
        lineEnd = end;
      }
    }
  }
  return lines.length > 0 ? lines : findUnnamedLines(text, codes);
};

type TextCut = TextRange & { element: PartElement; text: string };

/** What `ranges` of the joined text of `runs` are of each run's own text. */
const cutsOf = (
  runs: readonly TextRun[],
  ranges: readonly TextRange[],
): TextCut[] => {
  const cuts: TextCut[] = [];
  let runStart = 0;
  let index = 0;
  for (const { element, text } of runs) {
    const runEnd = runStart + text.length;
    let range = ranges[index];
    while (range !== undefined && range.start < runEnd) {
      if (element !== null) {
        cuts.push({
          element,
          text,
          start: Math.max(range.start - runStart, 0),
          end: Math.min(range.end - runStart, text.length),
        });
      }
      if (range.end > runEnd) {
        break;
      }
      index += 1;
      range = ranges[index];
    }
    runStart = runEnd;
  }
  return cuts;
};

const withoutRanges = (text: string, ranges: readonly TextRange[]): string => {
  let kept = "";
  let cursor = 0;
  for (const { start, end } of ranges.toSorted((a, b) => a.start - b.start)) {
    kept += text.slice(cursor, Math.max(cursor, start));
    cursor = Math.max(cursor, end);
  }
  return kept + text.slice(cursor);
};

// ── Footer Removal ──────────────────────────────────────

const footerRelsPathFor = (footerPath: string): string => {
  const name = footerPath.lastIndexOf("/") + 1;
  return `${footerPath.slice(0, name)}_rels/${footerPath.slice(name)}.rels`;
};

type StampLinks = {
  links: ReadonlySet<PartElement>;
  /** Relationships nothing in the footer uses once the links are gone. */
  relationshipIds: ReadonlySet<string>;
};

/** The code of the verification page a relationship opens, by its id. */
const verificationTargets = (
  relationships: PackageList | null,
): ReadonlyMap<string, string> => {
  const codes = new Map<string, string>();
  for (const item of relationships === null ? [] : relationships.items) {
    const id = attributeOf(item, "Id");
    const target = attributeOf(item, "Target") ?? "";
    const code = target.slice(-VERIFICATION_CODE_LENGTH);
    if (
      id !== undefined &&
      isVerificationCode(code) &&
      target.slice(0, -VERIFICATION_CODE_LENGTH).endsWith(VERIFY_PATH)
    ) {
      codes.set(id, code);
    }
  }
  return codes;
};

/** The outermost of `elements`, which are in document order. */
const outermost = (elements: readonly PartElement[]): PartElement[] => {
  const outer: PartElement[] = [];
  for (const element of elements) {
    if (element.start >= (outer.at(-1)?.end ?? 0)) {
      outer.push(element);
    }
  }
  return outer;
};

/**
 * The stamps' links, also under the id an editor gave them when it saved: one
 * between the bookmarks that reads the code it opens. Another link to a
 * verification page is a person's.
 */
const findStampLinks = (
  footer: FooterPart,
  regions: readonly TextRange[],
  relationships: PackageList | null,
): StampLinks => {
  const codes = verificationTargets(relationships);
  const relationshipIds = new Set([STAMP_HYPERLINK_REL_ID, ...codes.keys()]);
  // A picture can use the relationship of a link, too.
  const users = footer.elements.filter((element) =>
    relationshipIds.has(relationshipIdOf(element) ?? ""),
  );
  const candidates = users.filter((user) => isWordElement(user, "hyperlink"));
  const links = new Set(
    candidates.filter(
      (link) => relationshipIdOf(link) === STAMP_HYPERLINK_REL_ID,
    ),
  );
  const enclosed = outermost(elementsIn(candidates, regions).flat());
  for (const [index, runs] of textRunsIn(footer, enclosed).entries()) {
    const link = enclosed[index];
    const code =
      link === undefined ? undefined : codes.get(relationshipIdOf(link) ?? "");
    if (
      link !== undefined &&
      code !== undefined &&
      joinedText(runs).includes(`${VERIFICATION_CODE_PREFIX}${code}`)
    ) {
      links.add(link);
    }
  }
  for (const user of users) {
    if (!links.has(user)) {
      relationshipIds.delete(relationshipIdOf(user) ?? "");
    }
  }
  return { links, relationshipIds };
};

type TextsWithoutStampsOptions = {
  regions: readonly TextRange[];
  links: ReadonlySet<PartElement>;
  /** What the file says its stamp's reference is. */
  reference: string | null;
};

/**
 * The text that stays of each run a stamp has text in. Of a line a person
 * changed, only the codes in the stamp's own links are known to be ours.
 */
const textsWithoutStamps = (
  footer: FooterPart,
  { regions, links, reference }: TextsWithoutStampsOptions,
): ReadonlyMap<PartElement, string> => {
  const outerLinks = outermost(
    footer.elements.filter((element) => links.has(element)),
  );
  const cuts = [
    ...textRunsIn(footer, regions).flatMap((runs) =>
      cutsOf(runs, findStampLines(runs, reference)),
    ),
    ...textRunsIn(footer, outerLinks).flatMap((runs) =>
      cutsOf(runs, findVerificationCodes(joinedText(runs))),
    ),
  ];
  const texts = new Map<PartElement, string>();
  for (const [element, own] of Map.groupBy(cuts, (cut) => cut.element)) {
    texts.set(element, withoutRanges(own[0]?.text ?? "", own));
  }
  return texts;
};

/** Elements that are there for their text: an emptied one goes with it. */
const TEXT_HOLDERS = ["r", "hyperlink", "ins", "smartTag"] as const;
/** What a paragraph or a run says about itself, beside its content. */
const TEXT_PROPERTIES = [
  "pPr",
  "rPr",
  "proofErr",
  "lastRenderedPageBreak",
] as const;

/** A paragraph elsewhere, in a cell or a text box, is the one its place needs. */
const isFooterParagraph = ({ element, parent }: FooterNode): boolean =>
  parent === null && isWordElement(element, "p");

type StampContent = {
  bookmarks: ReadonlySet<PartElement>;
  links: ReadonlySet<PartElement>;
  texts: ReadonlyMap<PartElement, string>;
};

/**
 * The stamps' own elements, and those that hold nothing else. A picture, a
 * field, a tab or a bookmark of someone else's is content and keeps them.
 */
const findStampNodes = (
  nodes: readonly FooterNode[],
  { bookmarks, links, texts }: StampContent,
): ReadonlySet<FooterNode> => {
  const stamps = new Set<FooterNode>();
  const emptied = new Set<FooterNode | null>();
  const filled = new Set<FooterNode | null>();
  // Backwards, so an element comes after everything inside it.
  for (const node of nodes.toReversed()) {
    const { element, parent } = node;
    const isHolder = isOneOf(element, TEXT_HOLDERS) || isFooterParagraph(node);
    if (
      bookmarks.has(element) ||
      texts.get(element) === "" ||
      (!filled.has(node) &&
        (links.has(element) || (isHolder && emptied.has(node))))
    ) {
      stamps.add(node);
      emptied.add(parent);
    } else if (
      !isOneOf(element, TEXT_PROPERTIES) &&
      !(
        isWordElement(element, "t") &&
        element.contentStart >= element.contentEnd
      )
    ) {
      filled.add(parent);
    }
  }
  return stamps;
};

const XML_SPACE = "xml:space";

/** `text` in place of the run's own, with the spaces at its ends. */
const textEdits = (run: PartElement, text: string): PartEdit[] => {
  const content = {
    start: run.contentStart,
    end: run.contentEnd,
    text: escapeXml(text),
  };
  if (text === text.trim() || attributeOf(run, XML_SPACE) === "preserve") {
    return [content];
  }
  const attributes = Object.entries({
    ...run.attributes,
    [XML_SPACE]: "preserve",
  }).map(([name, value]) => ` ${name}="${escapeXml(value)}"`);
  return [
    {
      start: run.start,
      end: run.contentStart,
      text: `<${run.name}${attributes.join("")}>`,
    },
    content,
  ];
};

type ReplaceStampsOptions = {
  /** What the file says its stamp's reference is. */
  reference: string | null;
  relationships: PackageList | null;
  /** The new stamp's paragraph, or null to leave the footer without one. */
  line: string | null;
};

type ReplacedStamps = {
  xml: string;
  /** Relationships only the stamps used. */
  relationshipIds: ReadonlySet<string>;
};

/**
 * Take the stamps out of a footer and keep everything beside them. `line` goes
 * where a paragraph held nothing but a stamp, else to the end.
 */
const replaceStamps = (
  footer: FooterPart,
  { reference, relationships, line }: ReplaceStampsOptions,
): ReplacedStamps => {
  const { xml, root, nodes } = footer;
  const { bookmarks, regions } = findStamps(footer);
  const { links, relationshipIds } = findStampLinks(
    footer,
    regions,
    relationships,
  );
  const texts = textsWithoutStamps(footer, { regions, links, reference });
  const stamps = findStampNodes(nodes, { bookmarks, links, texts });

  const edits: PartEdit[] = [];
  const paragraphs: PartElement[] = [];
  let lastKept: PartElement | null = null;
  let removedUntil = 0;
  for (const node of nodes) {
    const { element, parent } = node;
    if (element.start < removedUntil) {
      continue;
    }
    if (stamps.has(node)) {
      removedUntil = element.end;
      if (isFooterParagraph(node)) {
        paragraphs.push(element);
      } else {
        edits.push(removal(element));
      }
      continue;
    }
    if (
      parent === null &&
      !isOneOf(element, ["bookmarkStart", "bookmarkEnd"])
    ) {
      lastKept = element;
    }
    const text = texts.get(element);
    if (text !== undefined) {
      pushEach(edits, textEdits(element, text));
    }
    if (links.has(element)) {
      edits.push(
        { start: element.start, end: element.contentStart, text: "" },
        { start: element.contentEnd, end: element.end, text: "" },
      );
    }
  }
  const last = paragraphs.pop();
  pushEach(edits, paragraphs.map(removal));
  if (last !== undefined) {
    // A footer ends in a paragraph: Word writes one behind a table, too.
    const isParagraphNeeded =
      lastKept === null || isWordElement(lastKept, "tbl");
    const rest = isParagraphNeeded ? `<${listItemName(footer, "p")}/>` : "";
    edits.push({ ...removal(last), text: line ?? rest });
  } else if (line !== null) {
    edits.push(insertion({ xml, into: root, at: "end", text: line }));
  }
  return { xml: editPart(xml, edits), relationshipIds };
};

type StripFootersOptions = StampedFootersOptions & {
  reference: string | null;
};

/** Remove every stamp from the footers, and nothing a person wrote there. */
const stripFooters = async (
  archive: DocxArchive,
  { reference, ...options }: StripFootersOptions,
): Promise<boolean> => {
  const { budget, skipped } = options;
  let stripped = false;
  for await (const { path, footer } of stampedFooters(archive, options)) {
    const relsPath = footerRelsPathFor(path);
    const relationships = openedPart(
      await loadPackageList(archive, relsPath, "relationships", budget),
      skipped,
    );
    const { xml, relationshipIds } = replaceStamps(footer, {
      reference,
      relationships,
      line: null,
    });
    if (xml === footer.xml) {
      continue;
    }
    archive.zip.set(path, xml);
    removeListItems(archive, {
      path: relsPath,
      list: relationships,
      isRemoved: (item) => relationshipIds.has(attributeOf(item, "Id") ?? ""),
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
  /** The reference of the stamp this one replaces, when the file names it. */
  earlierReference: string | null;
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

  const paths = findVisibleFooters(archive, document);
  if (paths.length > LIMITS.docxStampFooterPartsMax) {
    return Result.err(
      new DocxStampError({
        message:
          `DOCX references ${String(paths.length)} distinct footer parts ` +
          `(max ${String(LIMITS.docxStampFooterPartsMax)})`,
        reason: "too-many-footer-parts",
      }),
    );
  }

  const budget = footersBudget();
  const footers: FooterFile[] = [];
  for (const path of paths) {
    const footerXml = await readPart(archive, { path, part: "footer", budget });
    if (Result.isError(footerXml)) {
      return footerXml;
    }
    if (footerXml.value === null) {
      continue;
    }
    const footer = readFooterPart(footerXml.value);
    if (Result.isError(footer)) {
      return footer;
    }
    footers.push({ path, footer: footer.value });
  }
  const nextBookmarkId = await unusedBookmarkIds(
    archive,
    new Map([
      [DOCUMENT_PATH, xml],
      ...footers.map(({ path, footer }) => [path, footer.xml] as const),
    ]),
  );
  if (footers.length === 0) {
    return await createNewFooter(archive, {
      document,
      content,
      bookmarkId: nextBookmarkId(),
    });
  }
  // What is written has the budget of what reads it again.
  const writeBudget = footersBudget();
  for (const file of footers) {
    const updated = await updateExistingFooter(archive, {
      file,
      content,
      bookmarkId: nextBookmarkId(),
      budget,
      writeBudget,
    });
    if (Result.isError(updated)) {
      return updated;
    }
  }
  // A footer no section shows keeps no earlier stamp beside the new one.
  const others = new Set(footerPaths(archive, document.relationships));
  for (const path of paths) {
    others.delete(path);
  }
  const skipped: StampPartError[] = [];
  await stripFooters(archive, {
    paths: others,
    budget,
    skipped,
    reference: content.earlierReference,
  });
  reportSkippedParts("inject", skipped);
  return Result.ok();
};

/** Add the numbers in the tags of a part's bookmarks to `numbers`. */
const collectBookmarkNumbers = (xml: string, numbers: Set<number>): void => {
  let start = xml.indexOf("bookmarkStart");
  while (start !== -1) {
    // No attribute value holds a `<`, so the tag ends before the next one.
    const next = xml.indexOf("<", start);
    const end = next === -1 ? xml.length : next;
    for (const match of xml.slice(start, end).matchAll(BOOKMARK_NUMBER_RE)) {
      numbers.add(Number(match.groups?.["id"]));
    }
    start = xml.indexOf("bookmarkStart", end);
  }
};

/**
 * Hands out the smallest numbers no bookmark of the document has. `read` holds
 * the parts that were read already, by path; of the others, those within the
 * limit are searched.
 */
const unusedBookmarkIds = async (
  archive: DocxArchive,
  read: ReadonlyMap<string, string>,
): Promise<() => string> => {
  const used = new Set<number>();
  for (const xml of read.values()) {
    collectBookmarkNumbers(xml, used);
  }
  let left: number = LIMITS.docxStampSearchedPartsMaxBytes;
  for (const path of archive.zip.paths()) {
    const size = archive.zip.entry(path)?.size ?? 0;
    if (
      read.has(path) ||
      !path.startsWith("word/") ||
      !path.endsWith(".xml") ||
      size > left
    ) {
      continue;
    }
    left -= size;
    const xml = await archive.readEntryString(path);
    if (xml !== null) {
      collectBookmarkNumbers(xml, used);
    }
  }
  let next = 0;
  return () => {
    while (used.has(next)) {
      next += 1;
    }
    next += 1;
    return String(next - 1);
  };
};

/**
 * Find every footer part a section references, deduplicating parts shared by
 * multiple sections or page variants. A relationship without a reference is
 * used only as a fallback for the malformed packages the previous behavior
 * tolerated.
 */
const findVisibleFooters = (
  archive: DocxArchive,
  { elements, relationships }: DocumentPart,
): string[] => {
  const paths = relatedFooterPaths(archive, relationships);
  const references = elements.filter((element) =>
    isWordElement(element, "footerReference"),
  );
  if (references.length === 0) {
    return [...paths.values()].slice(0, 1);
  }
  const visible = new Set<string>();
  for (const reference of references) {
    const path = paths.get(relationshipIdOf(reference) ?? "");
    if (path !== undefined) {
      visible.add(path);
    }
  }
  return [...visible];
};

type UpdateExistingFooterOptions = {
  file: FooterFile;
  content: StampFooterContent;
  bookmarkId: string;
  budget: ByteBudget;
  writeBudget: ByteBudget;
};

const updateExistingFooter = async (
  archive: DocxArchive,
  {
    file: { path, footer },
    content,
    bookmarkId,
    budget,
    writeBudget,
  }: UpdateExistingFooterOptions,
): Promise<Result<void, StampPartError>> => {
  const relsPath = footerRelsPathFor(path);
  const loaded = await loadPackageList(
    archive,
    relsPath,
    "relationships",
    budget,
  );
  if (Result.isError(loaded)) {
    return loaded;
  }
  const relationships = loaded.value;
  const { xml, relationshipIds } = replaceStamps(footer, {
    reference: content.earlierReference,
    relationships,
    line: buildStampParagraph({
      ...content,
      bookmarkId,
      declarations: stampDeclarations(footer.root),
    }),
  });
  return writePart(
    archive,
    { path, part: "footer", budget: writeBudget },
    xml,
  ).andThen(() =>
    writePart(
      archive,
      { path: relsPath, part: "relationships", budget: writeBudget },
      withRelationship(
        relationships,
        verificationRelationship(content.verifyUrl, namespacesOf(footer.root)),
        relationshipIds,
      ),
    ),
  );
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

type CreateNewFooterOptions = {
  document: DocumentPart;
  content: StampFooterContent;
  bookmarkId: string;
};

const createNewFooter = async (
  archive: DocxArchive,
  { document, content, bookmarkId }: CreateNewFooterOptions,
): Promise<Result<void, StampPartError>> => {
  const footerFileName = findAvailableFooterName(archive);
  const footerPath = `word/${footerFileName}`;
  const footerRId = "rId_stella_footer";
  const namespaces = namespacesOf(document.place);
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
  const related = writePart(
    archive,
    { path: DOCUMENT_RELS_PATH, part: "relationships", budget: partBudget() },
    withRelationship(document.relationships, {
      id: footerRId,
      type: `${namespaces.relationships}/footer`,
      target: footerFileName,
    }),
  );
  if (Result.isError(related)) {
    return related;
  }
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

const withFooterReference = (
  { xml, place, elements }: DocumentPart,
  footerRId: string,
): string => {
  const declarations = stampDeclarations(place);
  // A section has one default footer: this one replaces a missing part.
  const replaced = elements.filter(
    (element) =>
      isWordElement(element, "footerReference") &&
      element.start >= place.contentStart &&
      element.end <= place.contentEnd &&
      (wordAttributeOf(element, "type") ?? "default") === "default",
  );
  return editPart(xml, [
    ...replaced.map(removal),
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
  const relationships = openedPart(
    await loadPackageList(archive, DOCUMENT_RELS_PATH, "relationships"),
    skipped,
  );
  for await (const { footer } of stampedFooters(archive, {
    paths: footerPaths(archive, relationships),
    budget: footersBudget(),
    skipped,
  })) {
    const stamp = enclosedStamp(footer);
    if (stamp !== null) {
      return stamp;
    }
  }
  return null;
};

/** Read "2026/001/015.v3  stl:kx8mq2n4p3" between the stamp's bookmarks. */
const enclosedStamp = (footer: FooterPart): ExtractedStamp | null => {
  const { regions } = findStamps(footer);
  const text = textRunsIn(footer, regions)
    .map((runs) => joinedText(runs).replaceAll(OBJECT_TEXT, "").trim())
    .find((enclosed) => enclosed !== "");
  if (text === undefined) {
    return null;
  }
  const code = findVerificationCodes(text).at(0);
  return {
    verificationCode:
      code === undefined
        ? null
        : text.slice(code.start + VERIFICATION_CODE_PREFIX.length, code.end),
    stamp: withoutVerificationCode(text).replaceAll(LINE_END, " ") || null,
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
    Array.from(code).every((character) =>
      VERIFICATION_CODE_CHARACTERS.has(character),
    )
    ? lastLineOf(text.slice(0, prefixStart).trimEnd())
    : text;
};

// ── XML Utilities ───────────────────────────────────────

const escapeXml = (str: string): string =>
  str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
