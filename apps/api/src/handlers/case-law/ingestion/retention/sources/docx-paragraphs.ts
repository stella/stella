// parser-output-unchanged: HTML parser bindings come from their package owner; DOM and serialization behavior are unchanged.
/**
 * The paragraphs a Word file states, read straight from its package.
 *
 * Written for retention projections, so it shares nothing with the document
 * reader the parsers use: it walks the WordprocessingML itself and keeps what
 * a reader of the file sees, which is every paragraph of the body (table
 * cells and text boxes included) and of the foot- and endnotes. Page headers
 * and footers live in parts of their own and are left out, as are tracked
 * deletions, field instructions, hidden runs and the fallback copy of
 * alternate content, none of which is visible text.
 */
import { Result } from "better-result";
import { promisify } from "node:util";
import { inflateRaw } from "node:zlib";

import { load } from "@stll/html";
import { type AnyNode, isTag, isText } from "@stll/html/nodes";

import { hexValue } from "@/api/handlers/case-law/ingestion/retention/sources/hex-value";

const EOCD_SIGNATURE = 0x06_05_4b_50;
const CENTRAL_SIGNATURE = 0x02_01_4b_50;
const LOCAL_SIGNATURE = 0x04_03_4b_50;
/** The end record is 22 bytes plus a comment of at most 64 KiB. */
const EOCD_MAX_DISTANCE = 22 + 0xff_ff;
const STORED = 0;
const DEFLATED = 8;
/** A 32-bit size field holding this says the real size is in a ZIP64 record. */
const ZIP64_MARKER = 0xff_ff_ff_ff;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const inflateEntry = promisify(inflateRaw);

/**
 * Each entry's bytes by name, or `null` for a package this cannot open.
 * Only the parts asked for are inflated.
 */
const readZipEntries = async (
  bytes: Uint8Array,
  wanted: ReadonlySet<string>,
): Promise<Map<string, Uint8Array> | null> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lowest = Math.max(0, bytes.length - EOCD_MAX_DISTANCE);
  let eocd = -1;
  for (let at = bytes.length - 22; at >= lowest; at -= 1) {
    if (view.getUint32(at, true) === EOCD_SIGNATURE) {
      eocd = at;
      break;
    }
  }
  if (eocd === -1) {
    return null;
  }
  const entryCount = view.getUint16(eocd + 10, true);
  let cursor = view.getUint32(eocd + 16, true);
  const names = new TextDecoder();
  const entries = new Map<string, Uint8Array>();
  let outputBytes = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (
      cursor + 46 > bytes.length ||
      view.getUint32(cursor, true) !== CENTRAL_SIGNATURE
    ) {
      return null;
    }
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = names.decode(
      bytes.subarray(cursor + 46, cursor + 46 + nameLength),
    );
    cursor += 46 + nameLength + extraLength + commentLength;
    if (!wanted.has(name)) {
      continue;
    }
    if (
      compressedSize === ZIP64_MARKER ||
      localOffset + 30 > bytes.length ||
      view.getUint32(localOffset, true) !== LOCAL_SIGNATURE
    ) {
      return null;
    }
    const dataStart =
      localOffset +
      30 +
      view.getUint16(localOffset + 26, true) +
      view.getUint16(localOffset + 28, true);
    if (dataStart + compressedSize > bytes.length) {
      return null;
    }
    const budget = Math.min(MAX_ENTRY_BYTES, MAX_TOTAL_BYTES - outputBytes);
    if (budget <= 0) {
      return null;
    }
    const data = bytes.subarray(dataStart, dataStart + compressedSize);
    let content: Uint8Array;
    if (method === STORED) {
      if (data.byteLength > budget) {
        return null;
      }
      content = data;
    } else if (method === DEFLATED) {
      // The async native decoder stops at the remaining output budget,
      // independently of the archive's declared uncompressed sizes.
      const inflated = (
        await Result.tryPromise(
          async () => await inflateEntry(data, { maxOutputLength: budget }),
        )
      ).unwrapOr(null);
      if (inflated === null) {
        return null;
      }
      content = inflated;
    } else {
      return null;
    }
    outputBytes += content.byteLength;
    entries.set(name, content);
  }
  return entries;
};

/** Local name of an element, without its namespace prefix. */
const localName = (node: AnyNode): string | undefined =>
  isTag(node) ? (node.name.split(":").at(-1) ?? node.name) : undefined;

const originalAttribute = (node: AnyNode, name: string): string | undefined =>
  isTag(node) ? node.attribs[`w:${name}`] : undefined;

const WORD_NAMESPACE =
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

const resolveNamespace = (node: AnyNode, prefix: string) => {
  for (
    let ancestor: AnyNode | null = node;
    ancestor !== null;
    ancestor = ancestor.parent
  ) {
    const uri = isTag(ancestor)
      ? ancestor.attribs[`xmlns:${prefix}`]
      : undefined;
    if (uri !== undefined) {
      return uri;
    }
  }
  return undefined;
};

const wordAttribute = (node: AnyNode, name: string): string | undefined => {
  if (!isTag(node)) {
    return undefined;
  }
  for (const [qualifiedName, value] of Object.entries(node.attribs)) {
    const colon = qualifiedName.indexOf(":");
    if (
      colon > 0 &&
      qualifiedName.slice(colon + 1) === name &&
      resolveNamespace(node, qualifiedName.slice(0, colon)) === WORD_NAMESPACE
    ) {
      return value;
    }
  }
  return undefined;
};

/** Run properties that switch a toggle off say so with one of these. */
const OFF_VALUES = new Set(["0", "false", "off"]);

const childNamed = (node: AnyNode | undefined, name: string) =>
  node !== undefined && isTag(node)
    ? node.children.find((child) => localName(child) === name)
    : undefined;

const hasDirectHiddenProperty = (run: AnyNode): boolean => {
  const properties = childNamed(run, "rPr");
  return (
    properties !== undefined &&
    isTag(properties) &&
    properties.children.some(
      (child) =>
        localName(child) === "vanish" &&
        !OFF_VALUES.has(originalAttribute(child, "val") ?? ""),
    )
  );
};

const hiddenCharacterStyles = (styles: readonly AnyNode[]) => {
  const definitions = new Map(
    styles.flatMap((style) => {
      const id = wordAttribute(style, "styleId");
      return id === undefined ? [] : [[id, style] as const];
    }),
  );
  return (run: AnyNode) => {
    const props = childNamed(run, "rPr");
    const direct = childNamed(props, "vanish");
    if (direct !== undefined) {
      return !OFF_VALUES.has(wordAttribute(direct, "val") ?? "");
    }
    let style = childNamed(props, "rStyle");
    let hidden = false;
    const visited = new Set<string>();
    while (style !== undefined) {
      const id = wordAttribute(style, "val");
      if (id === undefined || visited.has(id)) {
        break;
      }
      visited.add(id);
      const definition = definitions.get(id);
      const vanish = childNamed(childNamed(definition, "rPr"), "vanish");
      if (
        vanish !== undefined &&
        !OFF_VALUES.has(wordAttribute(vanish, "val") ?? "")
      ) {
        hidden = !hidden;
      }
      style = childNamed(definition, "basedOn");
    }
    return hidden;
  };
};

const SUPPORTED_CHOICE_NAMESPACES = new Set([
  WORD_NAMESPACE,
  "http://schemas.openxmlformats.org/drawingml/2006/main",
  "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingShape",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup",
  "urn:schemas-microsoft-com:vml",
]);

const isSupportedChoice = (node: AnyNode) => {
  const requires = isTag(node) ? node.attribs["Requires"]?.trim() : undefined;
  return (
    Boolean(requires) &&
    (requires ?? "")
      .split(/\s+/u)
      .every((prefix) =>
        SUPPORTED_CHOICE_NAMESPACES.has(resolveNamespace(node, prefix) ?? ""),
      )
  );
};

const NON_TEXT_SUBTREES = ["del", "delText", "instrText", "rPr", "pPr"];
const SKIPPED_BY_PROJECTION = {
  original: new Set([...NON_TEXT_SUBTREES, "Fallback"]),
  "word-visible": new Set([...NON_TEXT_SUBTREES, "moveFrom"]),
};

type DocxProjection = keyof typeof SKIPPED_BY_PROJECTION;

/**
 * Every paragraph under `root`, in document order. A paragraph nested in
 * another one (a text box anchored in it) is its own entry, so neither
 * paragraph's text is counted inside the other.
 */
const paragraphsOf = (
  roots: readonly AnyNode[],
  projection: DocxProjection,
  isHiddenRun: (run: AnyNode) => boolean,
): string[] => {
  const paragraphs: string[] = [];
  const skipped = SKIPPED_BY_PROJECTION[projection];
  const attribute =
    projection === "word-visible" ? wordAttribute : originalAttribute;
  const walk = (node: AnyNode, into: string[]): void => {
    const name = localName(node);
    if (name === undefined) {
      return;
    }
    if (skipped.has(name) || (name === "r" && isHiddenRun(node))) {
      return;
    }
    if (projection === "word-visible" && name === "AlternateContent") {
      const branches = isTag(node) ? node.children : [];
      const visible =
        branches.find(
          (child) => localName(child) === "Choice" && isSupportedChoice(child),
        ) ?? branches.find((child) => localName(child) === "Fallback");
      if (visible !== undefined) {
        walk(visible, into);
      }
      return;
    }
    switch (name) {
      case "p": {
        const own: string[] = [];
        // Reserve this paragraph's slot before its nested ones are added,
        // so the list stays in reading order.
        const slot = paragraphs.length;
        paragraphs.push("");
        for (const child of isTag(node) ? node.children : []) {
          walk(child, own);
        }
        paragraphs[slot] = own.join("");
        return;
      }
      case "t":
        for (const child of isTag(node) ? node.children : []) {
          if (isText(child)) {
            into.push(child.data);
          }
        }
        return;
      case "tab":
      case "ptab":
        into.push("\t");
        return;
      case "br":
      case "cr":
        into.push("\n");
        return;
      case "noBreakHyphen":
        into.push("‑");
        return;
      case "sym": {
        // Hex, at most five digits, so always within Unicode's range.
        const code = hexValue(attribute(node, "char") ?? "", 5);
        if (code !== undefined) {
          into.push(String.fromCodePoint(code));
        }
        return;
      }
      default:
        for (const child of isTag(node) ? node.children : []) {
          walk(child, into);
        }
    }
  };
  for (const root of roots) {
    walk(root, []);
  }
  return paragraphs;
};

const DOCUMENT_PART = "word/document.xml";
const STYLES_PART = "word/styles.xml";
const NOTE_PARTS = ["word/footnotes.xml", "word/endnotes.xml"] as const;
const PARTS_BY_PROJECTION = {
  original: new Set([DOCUMENT_PART, ...NOTE_PARTS]),
  "word-visible": new Set([DOCUMENT_PART, STYLES_PART, ...NOTE_PARTS]),
} satisfies Record<DocxProjection, ReadonlySet<string>>;

/**
 * The paragraphs of a Word package, or `null` for bytes that are not one:
 * no central directory, an entry it cannot inflate, or no document part.
 * Sources can opt into Word visibility, which also reads character styles.
 */
export const docxParagraphs = async (
  bytes: Uint8Array,
  projection: DocxProjection = "original",
): Promise<string[] | null> => {
  const entries = await readZipEntries(bytes, PARTS_BY_PROJECTION[projection]);
  const document = entries?.get(DOCUMENT_PART);
  if (entries === null || document === undefined) {
    return null;
  }
  const decoder = new TextDecoder();
  const styleBytes = entries.get(STYLES_PART);
  const styles =
    styleBytes === undefined
      ? []
      : load(decoder.decode(styleBytes), { xml: true })
          .root()
          .children()
          .children()
          .toArray();
  const isHiddenRun =
    projection === "word-visible"
      ? hiddenCharacterStyles(styles)
      : hasDirectHiddenProperty;
  return [document, ...NOTE_PARTS.map((part) => entries.get(part))].flatMap(
    (part) => {
      if (part === undefined) {
        return [];
      }
      const $ = load(decoder.decode(part), { xml: true });
      return paragraphsOf(
        $.root().children().toArray(),
        projection,
        isHiddenRun,
      );
    },
  );
};
