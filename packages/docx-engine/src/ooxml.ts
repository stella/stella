/**
 * OOXML namespace URI and ID-generation helpers.
 *
 * IDs must be unique within the document; we scan for existing
 * ones and generate new IDs above the max.
 */

import * as slimdom from "slimdom";

import type { ZipArchive } from "@stll/docx-core/zip";
import { OOXML_NS } from "@stll/docx-utils";

export const W_NS = OOXML_NS.w;

/** Type guard that narrows `slimdom.Node` to `slimdom.Element`. */
export const isElement = (node: slimdom.Node): node is slimdom.Element =>
  node.nodeType === node.ELEMENT_NODE;

/**
 * Nearest ancestor (or self) that is a `w:<localName>` element, or `null`.
 * Used by loop expansion to decide whether an `{% for %}`/`{% endfor %}` marker
 * sits inside a table row (`w:tr`) or cell (`w:tc`).
 */
export const ancestorByLocalName = (
  node: slimdom.Node,
  localName: string,
): slimdom.Element | null => {
  let current: slimdom.Node | null = node;
  while (current) {
    if (
      isElement(current) &&
      current.localName === localName &&
      current.namespaceURI === W_NS
    ) {
      return current;
    }
    current = current.parentNode;
  }
  return null;
};

// ── ID helpers ────────────────────────────────────────────

/** Walk the DOM tree and collect all integer `w:id` attribute values. */
export const collectExistingIds = (doc: slimdom.Document): Set<number> => {
  const ids = new Set<number>();

  const walk = (node: slimdom.Node) => {
    if (isElement(node)) {
      const id = node.getAttributeNS(W_NS, "id") ?? node.getAttribute("w:id");
      if (id !== null) {
        const parsed = Number.parseInt(id, 10);
        if (!Number.isNaN(parsed)) {
          ids.add(parsed);
        }
      }
    }
    for (const child of node.childNodes) {
      walk(child);
    }
  };

  walk(doc);
  return ids;
};

/** Word uses 32-bit signed integers for w:id. */
const INT32_MAX = 2_147_483_647;

export const MAIN_DOCUMENT_PART_PATH = "word/document.xml";
const DOCUMENT_RELS_PATH = "word/_rels/document.xml.rels";

// Resolve against word/document.xml inside the archive only. Never let a URI
// or a path climbing above the package root name a template part.
const storyPath = (target: string) => {
  if (
    !target.endsWith(".xml") ||
    /[:?#\\]/u.test(target) ||
    target.startsWith("//")
  ) {
    return undefined;
  }
  const parts: string[] = target.startsWith("/") ? [] : ["word"];
  for (const part of target.split("/")) {
    if (part === "." || part === "") {
      continue;
    }
    if (part === "..") {
      if (parts.pop() === undefined) {
        return undefined;
      }
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
};

/**
 * Discovery, directives, AI adaptation and replacement must operate on the
 * same stories. Only sections and their internal relationships establish
 * membership. An unused header may still be present after editing in Word.
 */
export const templateContentPartPaths = async (
  zip: Pick<ZipArchive, "entry">,
  mainDocument?: slimdom.Document,
): Promise<string[]> => {
  const main = zip.entry(MAIN_DOCUMENT_PART_PATH);
  if (!main) {
    return [];
  }
  const body = [MAIN_DOCUMENT_PART_PATH];
  const rels = zip.entry(DOCUMENT_RELS_PATH);
  if (!rels) {
    return body;
  }
  const relationships = slimdom.parseXmlDocument(await rels.text());
  const targets = new Map<string, { path: string; reference: string }>();
  for (const rel of relationships.getElementsByTagNameNS(
    OOXML_NS.pr,
    "Relationship",
  )) {
    const mode = rel.getAttribute("TargetMode");
    if (mode !== null && mode !== "Internal") {
      continue;
    }
    const type = rel.getAttribute("Type");
    if (type !== `${OOXML_NS.r}/header` && type !== `${OOXML_NS.r}/footer`) {
      continue;
    }
    const id = rel.getAttribute("Id");
    const target = rel.getAttribute("Target");
    const path = target && storyPath(target);
    if (!id || !path || path === MAIN_DOCUMENT_PART_PATH || !zip.entry(path)) {
      continue;
    }
    targets.set(id, {
      path,
      reference:
        type === `${OOXML_NS.r}/header` ? "headerReference" : "footerReference",
    });
  }
  if (!targets.size) {
    return body;
  }

  const paths = new Set<string>();
  const document = mainDocument ?? slimdom.parseXmlDocument(await main.text());
  for (const section of document.getElementsByTagNameNS(W_NS, "sectPr")) {
    const parent = section.parentElement;
    if (
      parent?.namespaceURI !== W_NS ||
      (parent.localName !== "body" && parent.localName !== "pPr")
    ) {
      continue;
    }
    for (const ref of section.children) {
      const id = ref.getAttributeNS(OOXML_NS.r, "id");
      const target = id ? targets.get(id) : undefined;
      if (
        target &&
        ref.namespaceURI === W_NS &&
        ref.localName === target.reference
      ) {
        paths.add(target.path);
      }
    }
  }
  return [...body, ...[...paths].toSorted()];
};

// ── Text helpers ─────────────────────────────────────────

/**
 * Concatenate all `w:t` text in a paragraph (handles split
 * runs). Shared by placeholder discovery and block-directive
 * processing.
 */
export const paragraphText = (p: slimdom.Element): string => {
  let text = "";
  const walk = (node: slimdom.Node) => {
    if (isElement(node)) {
      if (node.localName === "t" && node.namespaceURI === W_NS) {
        text += node.textContent ?? "";
      } else {
        for (const child of node.childNodes) {
          walk(child);
        }
      }
    }
  };
  walk(p);
  return text;
};

/** Text owned by this paragraph; nested text-box paragraphs are separate units. */
export const paragraphOwnText = (paragraph: slimdom.Element): string => {
  let text = "";
  const walk = (node: slimdom.Node) => {
    if (!isElement(node)) {
      return;
    }
    if (
      node !== paragraph &&
      node.localName === "p" &&
      node.namespaceURI === W_NS
    ) {
      return;
    }
    if (node.localName === "t" && node.namespaceURI === W_NS) {
      text += node.textContent ?? "";
      return;
    }
    for (const child of node.childNodes) {
      walk(child);
    }
  };
  walk(paragraph);
  return text;
};

// ── ID helpers ────────────────────────────────────────────

/**
 * Create a monotonically increasing ID generator that starts
 * above the highest existing ID in the document.
 *
 * When IDs approach INT32_MAX, wraps around to find unused
 * values starting from 1, avoiding collisions with existing IDs.
 */
export const createIdGenerator = (existingIds: Set<number>): (() => number) => {
  let maxId = 0;
  for (const id of existingIds) {
    if (id > maxId) {
      maxId = id;
    }
  }
  let next = existingIds.size > 0 ? maxId + 1 : 1;

  // If existing IDs are already at the limit, find a gap from 1
  if (next > INT32_MAX) {
    next = 1;
    while (existingIds.has(next) && next <= INT32_MAX) {
      next++;
    }
  }

  return () => {
    const id = next;
    existingIds.add(id);
    next++;
    // Wrap around if we hit the ceiling
    if (next > INT32_MAX) {
      next = 1;
      while (existingIds.has(next) && next <= INT32_MAX) {
        next++;
      }
    }
    return id;
  };
};

/**
 * Remove one block-level unit (a paragraph, a row, or a whole table) and repair
 * the containers the removal would leave invalid: a `w:tc` must keep at least
 * one `w:p`, and a `w:tbl` at least one `w:tr` — Word reports a document
 * violating either as corrupt. Every directive removal path routes through
 * here (marker stripping, branch pruning, row removal, and the paragraph-index
 * fallback), so no path can invent a new way to empty a cell.
 */
export const removeBlockUnit = (unit: slimdom.Node): void => {
  const parent = unit.parentNode;
  if (!parent) {
    return;
  }
  if (isElement(unit) && unit.namespaceURI === W_NS && unit.localName === "p") {
    const properties = [...unit.childNodes].find(
      (child) =>
        isElement(child) &&
        child.namespaceURI === W_NS &&
        child.localName === "pPr",
    );
    if (
      properties &&
      isElement(properties) &&
      properties.getElementsByTagNameNS(W_NS, "sectPr").length > 0
    ) {
      // A section boundary owns page layout and header/footer references.
      // Retain that empty paragraph when its ordinary content is removed.
      for (const child of [...unit.childNodes]) {
        if (child !== properties) {
          unit.removeChild(child);
        }
      }
      return;
    }
  }
  // Resolve the containers to repair from the PARENT, not the direct
  // parent-child relation: a row-level content control wraps its `w:tr` in
  // `w:sdt`/`w:sdtContent`, so the enclosing table is an ancestor rather than
  // the row's parent, and a table-shell check on `parent` alone would miss it.
  const cell = ancestorByLocalName(parent, "tc");
  const table = ancestorByLocalName(parent, "tbl");
  const couldDropRow = !(
    isElement(unit) &&
    unit.namespaceURI === W_NS &&
    unit.localName === "p"
  );
  parent.removeChild(unit);

  // The last row left the table: drop the shell, then repair whatever cell the
  // table itself lived in. Removing a `w:p` cannot remove any `w:tr`.
  if (couldDropRow && table && !hasWordDescendant(table, "tr")) {
    removeBlockUnit(table);
    return;
  }

  const doc = cell?.ownerDocument;
  if (cell && doc && !hasWordDescendant(cell, "p")) {
    cell.append(doc.createElementNS(W_NS, "w:p"));
  }
};

const hasWordDescendant = (
  root: slimdom.Element,
  localName: string,
): boolean => {
  const stack: slimdom.Node[] = [...root.childNodes];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined || !isElement(node)) {
      continue;
    }
    if (node.namespaceURI === W_NS && node.localName === localName) {
      return true;
    }
    for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
      const child = node.childNodes[i];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }
  return false;
};
