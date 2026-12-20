import { panic, Result } from "better-result";

export const FINDOK_MEMBER_FAILURE_PART = {
  decision: "document-xml-read-failure",
  headnote: "headnote-xml-read-failure",
} as const;

export const FINDOK_SEGMENT_TEXT = {
  text: "txt",
  sentence: "txtascii",
} as const;

export const FINDOK_SEGMENT_FIELDS = {
  dok_fassungsnr: "dok_fassungsnr",
  dokformat: "dokformat",
  fsgnr: "fsgnr",
  gid: "gid",
  id_multifassung: "id_multifassung",
  inkraftbis: "inkraftbis",
  inkraftvon: "inkraftvon",
  keinrs: "keinrs",
  korrdat: "korrdat",
  lastchangedat: "lastchangedat",
  neuzdat: "neuzdat",
  rsnr: "rsnr",
  ...FINDOK_SEGMENT_TEXT,
  segbez: "segbez",
  segnr2: "segnr2",
  stammnr: "stammnr",
  uebersex_net: "uebersex_net",
  ngesamt: "ngesamt",
} as const;

export const FINDOK_ENVELOPE_FIELDS = {
  appdat: "appdat",
  appdatbis: "appdatbis",
  av_veroeffentlicht: "av_veroeffentlicht",
  behoerde: "behoerde",
  betreff: "betreff",
  doktyptxt: "doktyptxt",
  ecli: "ecli",
  erstfass: "erstfass",
  fsgnr: "fsgnr",
  gid: "gid",
  gz: "gz",
  lastchangedat: "lastchangedat",
  stammnr: "stammnr",
  vadat: "vadat",
} as const;

export const FINDOK_FISCAL_FIELDS = {
  subjects: "matbez_erf",
  terms: "fachaus_erf",
  subjectCodes: "matnr_erf",
  references: "vgesamt_erf",
  referenceSources: "vquelle_erf",
  statutes: "ngesamt_erf",
  headings: "uebersex_net",
} as const;

type XmlNode = {
  readonly nodeType: number;
  readonly nodeValue: string | null;
};

type XmlElement = XmlNode & {
  readonly tagName: string;
  readonly namespaceURI: string | null;
  readonly localName: string;
  readonly attributes: readonly {
    readonly name: string;
    readonly value: string;
  }[];
  readonly children: readonly XmlElement[];
  readonly childNodes: readonly XmlNode[];
};

const ELEMENT = 1;
const TEXT = 3;
const CDATA = 4;

type TextRun = { beforeChild: number; value: string };

export type FindokOccurrence = {
  ordinal: number;
  parent: number | null;
  name: string;
  localName: string;
  namespaceIndex: number | null;
  attributes: { name: string; value: string }[];
  text: { type: "blank" | "present"; runs: TextRun[] };
};

type PendingElement = {
  node: XmlElement;
  ordinal: number;
  parent: number | null;
};

// One allowance covers both work and UTF-8 output. Prepay the fixed passes
// over each element (field selection, slot pairing, projection and retention)
// before retaining it. Grouping and subtree expansion charge visits directly.
export const FINDOK_MEMBER_FACTOR = 40;
const FIELD_PASSES = 64;
// The root is indexed and inventoried but never selected as a field.
const ROOT_PASSES = 4;
const ELEMENT_WORK = 192;
const INVENTORY_ENVELOPE_BYTES = 64;
const SHORT_PREFIX_BYTES = 48;
const XML_PATH_LIMIT = 128;
const XML_PREFIX = "xml/";
const OVER_BUDGET = { type: "invalid", reason: "over-budget" } as const;

// A lower-cost admission pass precedes the DOM allocation. Skip markup
// examples in comments, processing instructions and CDATA. This counts
// structure only. The XML parser remains the sole source of field values.
const admitsStructure = (xml: string, limit: number) => {
  let remaining = limit;
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf("<", cursor);
    if (start === -1) {
      break;
    }
    cursor = start + 1;
    const delimiter = sectionEnd(xml, start);
    if (delimiter) {
      const end = xml.indexOf(delimiter, cursor + 1);
      if (end === -1) {
        break;
      }
      cursor = end + delimiter.length;
      continue;
    }
    if (xml[cursor] === "/") {
      continue;
    }
    // Count each element and the extra indexing work for group candidates.
    remaining -= ELEMENT_WORK;
    if (xml.startsWith(HEADER, cursor) || xml.startsWith(BODY, cursor)) {
      remaining -= ELEMENT_WORK;
    }
    if (remaining < 0) {
      return false;
    }
  }
  return true;
};

const sectionEnd = (xml: string, start: number) => {
  if (xml.startsWith("<!--", start)) {
    return "-->";
  }
  if (xml.startsWith("<![CDATA[", start)) {
    return "]]>";
  }
  if (xml.startsWith("<?", start)) {
    return "?>";
  }
  return undefined;
};

const GROUP_BYTES = 640;
const OCCURRENCE_BYTES = 144;
const ATTRIBUTE_BYTES = 24;
const TEXT_RUN_BYTES = 40;
const FIELD_BYTES = 96;
// A UTF-8 byte in a stored value expands to at most three percent-encoded
// characters. Field projections also keep identifiers and searchable text.
const ENCODED_BYTES = 3;
const PROJECTED_TEXT_BYTES = 6;
const RETENTION_BYTES = 8;

const memberBudget = (xml: string, hash: (text: string) => string) => {
  const encoder = new TextEncoder();
  const limit = encoder.encode(xml).byteLength * FINDOK_MEMBER_FACTOR;
  let spent = 0;
  let reserved = 0;
  const charge = (units: number) => {
    if (units > limit - spent) {
      return false;
    }
    spent += units;
    return true;
  };
  const reserve = (units: number) => {
    if (!charge(units)) {
      return false;
    }
    reserved += units;
    return true;
  };
  const bytes = (value: string) => encoder.encode(value).byteLength;
  // XML names cannot contain quotes, controls, or backslashes.
  const key = (value: string) => charge(bytes(value) + 3);
  const occurrence = (node: XmlElement) => {
    if (
      !reserve(OCCURRENCE_BYTES + bytes(node.tagName) + bytes(node.localName))
    ) {
      return false;
    }
    for (const attribute of node.attributes) {
      if (
        !reserve(
          ATTRIBUTE_BYTES +
            bytes(attribute.name) +
            ENCODED_BYTES * bytes(attribute.value),
        )
      ) {
        return false;
      }
    }
    return true;
  };
  return {
    charge,
    reserve,
    occurrence,
    key,
    bytes,
    hash,
    limit,
    usage: () => ({ spent, limit, reserved }),
  };
};

type Budget = ReturnType<typeof memberBudget>;

// A run's offset counts element children. Comments and instructions neither
// contribute characters nor split a run. Keep whitespace even on blank nodes.
const walkMember = (root: XmlElement, budget: Budget) => {
  if (!budget.charge(INVENTORY_ENVELOPE_BYTES)) {
    return OVER_BUDGET;
  }
  const occurrences: FindokOccurrence[] = [];
  const namespaces = new Map<string, number>();
  const intern = (uri: string | null) => {
    if (uri === null) {
      return null;
    }
    const index = namespaces.get(uri);
    if (index !== undefined) {
      return index;
    }
    if (!budget.reserve(ENCODED_BYTES * budget.bytes(uri) + 3)) {
      return undefined;
    }
    const next = namespaces.size;
    namespaces.set(uri, next);
    return next;
  };
  const pending: PendingElement[] = [{ node: root, ordinal: 1, parent: null }];
  for (let item = pending.pop(); item; item = pending.pop()) {
    const { node, ordinal, parent } = item;
    const childNodes = node.childNodes;
    const attributes = node.attributes;
    // childNodes, the DOM children getter, the pending stack and direct
    // text runs each traverse at most one copy of this sibling sequence.
    if (
      !budget.charge(
        (parent === null ? ROOT_PASSES : FIELD_PASSES) +
          5 * childNodes.length +
          3 * attributes.length,
      )
    ) {
      return OVER_BUDGET;
    }
    if (!budget.occurrence(node)) {
      return OVER_BUDGET;
    }
    const elements = node.children;
    const namespaceIndex = intern(node.namespaceURI);
    if (namespaceIndex === undefined) {
      return OVER_BUDGET;
    }
    const index = occurrences.length;
    const ordinals = new Map<string, number>();
    const children: PendingElement[] = [];
    const runs: TextRun[] = [];
    for (const child of childNodes) {
      if (child.nodeType === ELEMENT) {
        const element =
          elements.at(children.length) ??
          panic("Findok DOM element missing from its parent's children");
        const name = element.tagName;
        const childOrdinal = (ordinals.get(name) ?? 0) + 1;
        ordinals.set(name, childOrdinal);
        children.push({
          node: element,
          parent: index,
          ordinal: childOrdinal,
        });
      } else if (child.nodeType === TEXT || child.nodeType === CDATA) {
        const beforeChild = children.length;
        const value = child.nodeValue ?? "";
        if (
          !budget.reserve(TEXT_RUN_BYTES + ENCODED_BYTES * budget.bytes(value))
        ) {
          return OVER_BUDGET;
        }
        const previous = runs.at(-1);
        if (previous?.beforeChild === beforeChild) {
          previous.value += value;
        } else {
          runs.push({ beforeChild, value });
        }
      }
    }
    const occurrence: FindokOccurrence = {
      ordinal,
      namespaceIndex,
      parent,
      name: node.tagName,
      localName: node.localName,
      attributes: attributes.map(({ name, value }) => ({ name, value })),
      text: {
        type: runs.some((run) => run.value.trim() !== "") ? "present" : "blank",
        runs,
      },
    };
    occurrences.push(occurrence);
    for (const child of children.toReversed()) {
      pending.push(child);
    }
  }
  const namespaceTable = [...namespaces.keys()];
  const grouped = groupFindokOccurrences(occurrences, namespaceTable, budget);
  if (grouped.type === "invalid") {
    return grouped;
  }
  return { ...grouped, occurrences, namespaces: namespaceTable };
};

export const findokOccurrencePath = (
  entries: FindokOccurrence[],
  index: number,
) => {
  const parts: string[] = [];
  let field = entries.at(index);
  while (field) {
    parts.push(
      field.parent === null ? field.name : `${field.name}[${field.ordinal}]`,
    );
    field = field.parent === null ? undefined : entries.at(field.parent);
  }
  return parts.toReversed().join("/");
};

export type FindokField = { localName: string; value: string };

// Expand only disjoint official field subtrees. Interleave direct runs with
// child values without copying a descendant string into every ancestor.
const subtreeText = (
  entries: FindokOccurrence[],
  start: number,
  budget: Budget,
) => {
  const chunks: string[] = [];
  const stack: {
    index: number;
    runs: TextRun[];
    next: number;
    children: number;
  }[] = [];
  for (let index = start; index < entries.length; index++) {
    if (!budget.charge(3)) {
      return undefined;
    }
    const field =
      entries.at(index) ??
      panic("Missing occurrence in the dense Findok inventory");
    if (index !== start && (field.parent === null || field.parent < start)) {
      break;
    }
    while (stack.length > 0 && stack.at(-1)?.index !== field.parent) {
      const completed = stack.pop();
      if (completed) {
        for (const run of completed.runs.slice(completed.next)) {
          chunks.push(run.value);
        }
      }
    }
    const parent = stack.at(-1);
    if (parent) {
      const run = parent.runs.at(parent.next);
      if (run?.beforeChild === parent.children) {
        chunks.push(run.value);
        parent.next++;
      }
      parent.children++;
    }
    for (const run of field.text.runs) {
      if (!budget.reserve(PROJECTED_TEXT_BYTES * budget.bytes(run.value))) {
        return undefined;
      }
    }
    stack.push({ index, runs: field.text.runs, next: 0, children: 0 });
  }
  for (const completed of stack.toReversed()) {
    for (const run of completed.runs.slice(completed.next)) {
      chunks.push(run.value);
    }
  }
  return chunks.join("");
};

const ROOT = "Segmente";
const SEGMENT = "Segment";
const HEADER = "Grundk";
const BODY = "Segk";
const SUFFIX = "_sub";

type Group = { name: string; fields: FindokField[]; ordered: FindokField[] };
type Context =
  | { type: "root" | "segment" }
  | { type: "group"; group: Group; repeated: string | null };

const projectField = (
  entries: FindokOccurrence[],
  { index, name }: { index: number; name: string },
  budget: Budget,
) => {
  const reference =
    name === FINDOK_FISCAL_FIELDS.references ||
    name === FINDOK_FISCAL_FIELDS.statutes ||
    name === FINDOK_SEGMENT_FIELDS.ngesamt;
  // References include the publisher slot and its resolution outcome.
  if (!budget.reserve(reference ? 2 * FIELD_BYTES : FIELD_BYTES)) {
    return undefined;
  }
  const value = subtreeText(entries, index, budget);
  if (value === undefined) {
    return undefined;
  }
  // Reserve the independent HTML walk and paragraph slots before the
  // retention reader can materialize this body.
  if (
    name === FINDOK_SEGMENT_TEXT.text &&
    !budget.charge(FIELD_BYTES + RETENTION_BYTES * budget.bytes(value))
  ) {
    return undefined;
  }
  return { localName: name, value };
};

// Only unqualified Segmente/(Segment/)?(Grundk|Segk)/(field_sub/)*field
// is official. An extension subtree cannot re-enter this grammar.
const groupFindokOccurrences = (
  occurrences: FindokOccurrence[],
  namespaces: string[],
  budget: Budget,
) => {
  // Reserve the parent index pass and the ordered grouping pass.
  if (!budget.charge(2 * occurrences.length)) {
    return OVER_BUDGET;
  }
  const prefixes = new Map<string, string>();
  const encoder = new TextEncoder();
  const prefixOf = (key: string) => {
    // Preserve short coverage labels. An unbounded element name must only
    // appear once, regardless of the number of attributes on this element.
    if (encoder.encode(key).byteLength <= SHORT_PREFIX_BYTES) {
      return key;
    }
    let id = prefixes.get(key);
    if (id === undefined) {
      if (!budget.key(key)) {
        return undefined;
      }
      id = budget.hash(key);
      prefixes.set(key, id);
    }
    return key.startsWith(XML_PREFIX) ? `${XML_PREFIX}#${id}` : `#${id}`;
  };
  const groups: FindokField[][] = [];
  const segments: FindokField[][] = [];
  const headerFields: FindokField[] = [];
  const segmentFields: FindokField[] = [];
  const statuteFields: FindokField[] = [];
  // A descendant must not copy an unbounded ancestor path or namespace URI.
  // Hash each URI once. Compact long paths before any children reuse them.
  const namespaceIds = namespaces.map(budget.hash);
  const paths: string[] = [];
  const extensionKey = ({
    parent,
    namespaceIndex,
    name,
    localName,
  }: FindokOccurrence) => {
    const ancestor =
      parent === null
        ? ""
        : `${paths[parent] ?? panic("Findok parent path missing")}/`;
    const component =
      namespaceIndex === null
        ? name
        : `{${namespaceIds[namespaceIndex] ?? panic("Findok namespace missing")}}${localName}`;
    const path = ancestor + component;
    paths.push(path.length > XML_PATH_LIMIT ? `#${budget.hash(path)}` : path);
    return XML_PREFIX + path;
  };
  const appendField = (group: Group, field: FindokField) => {
    if (
      (group.name === HEADER &&
        field.localName === FINDOK_FISCAL_FIELDS.statutes) ||
      (group.name === BODY && field.localName === FINDOK_SEGMENT_FIELDS.ngesamt)
    ) {
      statuteFields.push(field);
    }
    group.fields.push(field);
    group.ordered.push(field);
  };
  const contexts: (Context | undefined)[] = [];
  const names = new Set<string>();
  const add = (name: string) => {
    if (names.has(name)) {
      return true;
    }
    if (!budget.key(name)) {
      return false;
    }
    names.add(name);
    return true;
  };
  const inventory = (
    key: string,
    occurrence: FindokOccurrence,
    include: boolean,
  ) => {
    if ((include || occurrence.text.type === "present") && !add(key)) {
      return false;
    }
    if (occurrence.attributes.length === 0) {
      return true;
    }
    const prefix = prefixOf(key);
    return (
      prefix !== undefined &&
      occurrence.attributes.every((attribute) =>
        add(`${prefix}/@${attribute.name}`),
      )
    );
  };
  const parents = new Set(occurrences.map((field) => field.parent));
  for (const [index, occurrence] of occurrences.entries()) {
    const { parent, name, namespaceIndex } = occurrence;
    const owner = parent === null ? undefined : contexts[parent];
    let context: Context | undefined;
    let key = extensionKey(occurrence);
    let official = false;
    if (namespaceIndex === null) {
      if (parent === null && name === ROOT) {
        context = { type: "root" };
      } else if (owner?.type === "root" && name === SEGMENT) {
        context = { type: "segment" };
      } else if (
        (owner?.type === "root" || owner?.type === "segment") &&
        (name === HEADER || name === BODY)
      ) {
        if (!budget.reserve(GROUP_BYTES)) {
          return OVER_BUDGET;
        }
        const fields: FindokField[] = [];
        const destination = name === HEADER ? groups : segments;
        destination.push(fields);
        context = {
          type: "group",
          group: {
            name,
            fields,
            ordered: name === HEADER ? headerFields : segmentFields,
          },
          repeated: null,
        };
      } else if (owner?.type === "group") {
        const { group, repeated } = owner;
        if (name.endsWith(SUFFIX)) {
          const base = name.slice(0, -SUFFIX.length);
          if (repeated === null || repeated === base) {
            context = { type: "group", group, repeated: base };
          }
        } else if (repeated === null || repeated === name) {
          const field = projectField(occurrences, { index, name }, budget);
          if (!field) {
            return OVER_BUDGET;
          }
          key = `${group.name}/${name}`;
          official = true;
          appendField(group, field);
        }
      }
    }
    contexts.push(context);
    if (
      !inventory(key, occurrence, official || (!context && !parents.has(index)))
    ) {
      return OVER_BUDGET;
    }
  }
  return {
    type: "present" as const,
    groups,
    segments,
    headerFields,
    segmentFields,
    statuteFields,
    names: [...names],
    prefixes: [...prefixes.keys()],
  };
};

export const readFindokOccurrences = (
  readRoot: () => XmlElement | null,
  xml: string,
  hash: (text: string) => string,
) => {
  const budget = memberBudget(xml, hash);
  if (!admitsStructure(xml, budget.limit)) {
    return { entry: OVER_BUDGET, usage: budget.usage() };
  }
  const parsed = Result.try(readRoot);
  if (parsed.isErr() || !parsed.value) {
    return {
      entry: { type: "invalid", reason: "invalid-syntax" } as const,
      usage: budget.usage(),
    };
  }
  const entry = walkMember(parsed.value, budget);
  return { entry, usage: budget.usage() };
};
