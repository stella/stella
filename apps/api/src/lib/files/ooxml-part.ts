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
  type XmlNamespaceScope,
} from "@stll/docx-core/xml";
import { resolveNamespaceUri } from "@stll/docx-core/xml/namespaces";

import { xmlElements, xmlRootTag } from "@/api/lib/files/xml-scan";

/** What an element is, whatever prefix its part writes it with. */
export type ElementKind = {
  readonly localName: string;
  readonly namespace: string | undefined;
};

export type PartElement = ElementKind & {
  /** As written, prefix included. */
  readonly name: string;
  /** The namespace prefixes that hold inside the element. */
  readonly scope: XmlNamespaceScope | undefined;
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

/** The attribute as the part spells its name. */
export const attributeOf = (
  { attributes }: PartElement,
  name: string,
): string | undefined => {
  const value = attributes[name];
  return value === undefined ? undefined : String(value);
};

type AttributeName = {
  readonly namespaces: ReadonlySet<string>;
  readonly localName: string;
};

/** The attribute of that name in one of `namespaces`, under any prefix. */
export const namespacedAttributeOf = (
  { attributes, scope }: PartElement,
  { namespaces, localName }: AttributeName,
): string | undefined => {
  for (const [name, value] of Object.entries(attributes)) {
    const colon = name.indexOf(":");
    if (colon === -1 || name.slice(colon + 1) !== localName) {
      continue;
    }
    const namespace = resolveNamespaceUri(scope, name.slice(0, colon));
    if (namespace !== undefined && namespaces.has(namespace)) {
      return String(value);
    }
  }
  return undefined;
};

/** The declarations markup written into `place` needs for these prefixes. */
export const missingDeclarations = (
  { scope }: PartElement,
  prefixes: Readonly<Record<string, string>>,
): string =>
  Object.entries(prefixes)
    .filter(
      ([prefix, namespace]) => resolveNamespaceUri(scope, prefix) !== namespace,
    )
    .map(([prefix, namespace]) => ` xmlns:${prefix}="${namespace}"`)
    .join("");

type ScannedElement = ElementKind & {
  readonly element: XmlElement;
  readonly parent: XmlElement | undefined;
};

type KeepElement = (scanned: ScannedElement) => boolean;

type ReadFragmentOptions = {
  xml: string;
  /** Where `xml` starts in its part. */
  offset: number;
  scope: XmlNamespaceScope | undefined;
  keep: KeepElement;
};

const readFragment = ({
  xml,
  offset,
  scope,
  keep,
}: ReadFragmentOptions): PartElement[] | null => {
  const kept: { element: XmlElement; name: string; tagEnd: number }[] = [];
  const scan = scanStreamingXmlElements(
    xml,
    ({ element, parent, nameEnd, attributeValueSpans, trackSourceRange }) => {
      const { name, namespaceUri: namespace } = element;
      if (
        name === undefined ||
        !keep({ localName: xmlLocalName(name), namespace, element, parent })
      ) {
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
    scope,
  );
  if (scan.status === "unsupported") {
    return null;
  }
  return kept.map(({ element, name, tagEnd }) => {
    const { start, end } =
      getXmlSourceRange(element) ?? panic("A scanned element has no range");
    const contentEnd = tagEnd === end ? end : xml.lastIndexOf("<", end - 1);
    return {
      name,
      localName: xmlLocalName(name),
      namespace: element.namespaceUri,
      scope: element.namespaceScope,
      attributes: element.attributes ?? {},
      start: offset + start,
      contentStart: offset + tagEnd,
      contentEnd: offset + contentEnd,
      end: offset + end,
    };
  });
};

/**
 * The elements `keep` accepts, in document order, or null when the part is not
 * XML an OOXML reader opens.
 */
export const readPartElements = (
  xml: string,
  keep: KeepElement,
): PartElement[] | null =>
  readFragment({ xml, offset: 0, scope: undefined, keep });

const rootScope = (xml: string): XmlNamespaceScope | undefined => {
  const tag = xmlRootTag(xml);
  if (tag === null) {
    return undefined;
  }
  const alone = tag.endsWith("/>") ? tag : `${tag.slice(0, -1)}/>`;
  return readPartElements(alone, () => true)?.at(0)?.scope;
};

type ReadContainersOptions = {
  xml: string;
  container: { namespaces: ReadonlySet<string>; localName: string };
  keep: KeepElement;
};

/**
 * What `readPartElements` finds in the `container` elements of a part, without
 * reading the markup between them: a long document holds little else. The
 * containers have the prefix the root binds to their namespace. Null when it
 * binds none, or when a container cannot be read.
 */
export const readContainerElements = ({
  xml,
  container: { namespaces, localName },
  keep,
}: ReadContainersOptions): PartElement[] | null => {
  const scope = rootScope(xml);
  const prefix = scope?.bindings
    .entries()
    .find(([, namespace]) => namespaces.has(namespace))
    ?.at(0);
  if (prefix === undefined) {
    return null;
  }
  const containers = xmlElements(
    xml,
    prefix === "" ? localName : `${prefix}:${localName}`,
  );
  const elements: PartElement[][] = [];
  while (true) {
    const next = containers.next();
    if (next.done === true) {
      return next.value.status === "complete" ? elements.flat() : null;
    }
    const { start, end } = next.value;
    const read = readFragment({
      xml: xml.slice(start, end),
      offset: start,
      scope,
      keep,
    });
    if (read === null) {
      return null;
    }
    elements.push(read);
  }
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
  // An element without content has no nodes: its text is empty.
  return (
    owner.elements
      ?.map(({ type, text }) => (type === "text" ? String(text) : ""))
      .join("") ?? ""
  );
};

/** The part with `edits` made, which name ranges that do not overlap. */
export const editPart = (xml: string, edits: readonly PartEdit[]): string => {
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end, text } of edits.toSorted(
    (a, b) => a.start - b.start || a.end - b.end,
  )) {
    if (start < cursor) {
      return panic("Two edits of a part overlap");
    }
    parts.push(xml.slice(cursor, start), text);
    cursor = end;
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
      start: xml.lastIndexOf("/", into.end - 1),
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
  const elements = readPartElements(xml, ({ localName, element, parent }) => {
    if (rootElement === undefined) {
      rootElement = element;
      return localName === shape.root;
    }
    return parent === rootElement && localName === shape.item;
  });
  if (elements === null) {
    return null;
  }
  const [root, ...items] = elements;
  return root?.localName === shape.root ? { xml, root, items } : null;
};

/** `localName` as an element directly inside the part's root is spelled. */
export const listItemName = (
  { root }: Pick<PackageList, "root">,
  localName: string,
): string =>
  `${root.name.slice(0, root.name.lastIndexOf(":") + 1)}${localName}`;
