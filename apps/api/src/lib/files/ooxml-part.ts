/**
 * Reads and edits one XML part of an OOXML package through folio's XML reader.
 *
 * Reading is one pass that keeps the elements a caller asks for, with their
 * decoded attributes and their place in the text. An edit replaces ranges of
 * that text, so everything it does not name keeps its spelling.
 */
import { panic } from "better-result";

import {
  getXmlSourceRange,
  parseStreamingXml,
  scanStreamingXmlElements,
  type XmlElement,
} from "@stll/docx-core/xml";

export type PartElement = {
  /** As written, prefix included. */
  readonly name: string;
  readonly attributes: NonNullable<XmlElement["attributes"]>;
  readonly start: number;
  /** Where the content begins; `end` for an empty-element tag (`<a/>`). */
  readonly contentStart: number;
  /** Where the content ends; `end` for an empty-element tag. */
  readonly contentEnd: number;
  readonly end: number;
};

/** A replacement of `start` to `end`; an insertion when the two are equal. */
export type PartEdit = {
  readonly start: number;
  readonly end: number;
  readonly text: string;
};

const xmlLocalName = (name: string): string =>
  name.slice(name.lastIndexOf(":") + 1);

export const attributeOf = (
  { attributes }: PartElement,
  name: string,
): string | undefined => {
  const value = attributes[name];
  return value === undefined ? undefined : String(value);
};

type KeepElement = (
  name: string,
  element: XmlElement,
  parent: XmlElement | undefined,
) => boolean;

/**
 * The elements `keep` accepts, in document order, or null when the part is not
 * XML an OOXML reader opens.
 */
export const readPartElements = (
  xml: string,
  keep: KeepElement,
): PartElement[] | null => {
  const kept: { element: XmlElement; name: string; tagEnd: number }[] = [];
  const scan = scanStreamingXmlElements(
    xml,
    ({ element, parent, nameEnd, attributeValueSpans, trackSourceRange }) => {
      const { name } = element;
      if (name === undefined || !keep(name, element, parent)) {
        return;
      }
      trackSourceRange();
      // Past the last value no `>` belongs to an attribute.
      let lastValueEnd = nameEnd;
      for (const { end } of attributeValueSpans.values()) {
        lastValueEnd = Math.max(lastValueEnd, end);
      }
      kept.push({ element, name, tagEnd: xml.indexOf(">", lastValueEnd) + 1 });
    },
  );
  if (scan.status === "unsupported") {
    return null;
  }
  return kept.map(({ element, name, tagEnd }) => {
    const { start, end } =
      getXmlSourceRange(element) ?? panic("A scanned element has no range");
    return {
      name,
      attributes: element.attributes ?? {},
      start,
      contentStart: tagEnd,
      contentEnd: tagEnd === end ? end : xml.lastIndexOf("<", end - 1),
      end,
    };
  });
};

/** The text directly inside `element`, or inside its first `child`. */
export const partElementText = (
  xml: string,
  element: PartElement,
  child?: string,
): string | null => {
  const parsed = parseStreamingXml(xml.slice(element.start, element.end));
  if (parsed.status === "unsupported") {
    return panic("An element of a scanned part does not parse");
  }
  const read = parsed.value.elements?.at(0);
  const owner =
    child === undefined
      ? read
      : read?.elements?.find(
          ({ name }) => name !== undefined && xmlLocalName(name) === child,
        );
  if (owner === undefined) {
    return null;
  }
  return (owner.elements ?? [])
    .map(({ type, text }) => (type === "text" ? String(text) : ""))
    .join("");
};

export const editPart = (xml: string, edits: readonly PartEdit[]): string => {
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end, text } of edits.toSorted(
    (a, b) => a.start - b.start,
  )) {
    parts.push(xml.slice(cursor, Math.max(cursor, start)), text);
    cursor = Math.max(cursor, end);
  }
  parts.push(xml.slice(cursor));
  return parts.join("");
};

export const removal = ({ start, end }: PartElement): PartEdit => ({
  start,
  end,
  text: "",
});

type InsertionOptions = {
  xml: string;
  into: PartElement;
  at: "start" | "end";
  text: string;
};

/** Adds `text` to the content of `into`, opening an empty-element tag. */
export const insertion = ({
  xml,
  into,
  at,
  text,
}: InsertionOptions): PartEdit => {
  if (into.contentStart === into.end) {
    return {
      start: xml.lastIndexOf("/", into.end),
      end: into.end,
      text: `>${text}</${into.name}>`,
    };
  }
  const offset = at === "start" ? into.contentStart : into.contentEnd;
  return { start: offset, end: offset, text };
};

/** A part that is a list: a root holding elements of one kind. */
export type PackageList = {
  readonly xml: string;
  readonly root: PartElement;
  readonly items: readonly PartElement[];
};

type PackageListShape = {
  readonly root: string;
  readonly item: string;
};

export type PackageListKind =
  "contentTypes" | "customProperties" | "relationships";

/**
 * The lists a package describes itself with. Their producers choose the
 * namespace prefix, so elements are read by local name.
 */
export const PACKAGE_LISTS = {
  contentTypes: { root: "Types", item: "Override" },
  customProperties: { root: "Properties", item: "property" },
  relationships: { root: "Relationships", item: "Relationship" },
} as const satisfies Record<PackageListKind, PackageListShape>;

/** The list in `xml`, or null when it is not a readable one of `shape`. */
export const readPackageList = (
  xml: string,
  shape: PackageListShape,
): PackageList | null => {
  let rootElement: XmlElement | undefined;
  const elements = readPartElements(xml, (name, element, parent) => {
    if (rootElement === undefined) {
      rootElement = element;
      return xmlLocalName(name) === shape.root;
    }
    return parent === rootElement && xmlLocalName(name) === shape.item;
  });
  const root = elements?.at(0);
  return root === undefined || xmlLocalName(root.name) !== shape.root
    ? null
    : { xml, root, items: elements?.slice(1) ?? [] };
};

/** `localName` as an element beside the list's items is spelled. */
export const listItemName = (
  { root }: PackageList,
  localName: string,
): string =>
  `${root.name.slice(0, root.name.lastIndexOf(":") + 1)}${localName}`;
