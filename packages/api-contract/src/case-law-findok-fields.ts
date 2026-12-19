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

// A run's offset counts element children. Comments and instructions neither
// contribute characters nor split a run. Keep whitespace even on blank nodes.
export const readFindokOccurrences = (root: XmlElement) => {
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
    const next = namespaces.size;
    namespaces.set(uri, next);
    return next;
  };
  const pending: PendingElement[] = [{ node: root, ordinal: 1, parent: null }];
  for (let item = pending.pop(); item; item = pending.pop()) {
    const { node, ordinal, parent } = item;
    const index = occurrences.length;
    const ordinals = new Map<string, number>();
    const children: PendingElement[] = [];
    const runs: TextRun[] = [];
    for (const child of node.childNodes) {
      if (child.nodeType === ELEMENT) {
        const element = node.children[children.length];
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
        const previous = runs.at(-1);
        if (previous?.beforeChild === beforeChild) {
          previous.value += value;
        } else {
          runs.push({ beforeChild, value });
        }
      }
    }
    occurrences.push({
      ordinal,
      namespaceIndex: intern(node.namespaceURI),
      parent,
      name: node.tagName,
      localName: node.localName,
      attributes: node.attributes.map(({ name, value }) => ({ name, value })),
      text: {
        type: runs.some((run) => run.value.trim() !== "") ? "present" : "blank",
        runs,
      },
    });
    for (const child of children.toReversed()) {
      pending.push(child);
    }
  }
  return { occurrences, namespaces: [...namespaces.keys()] };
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
const subtreeText = (entries: FindokOccurrence[], start: number) => {
  const chunks: string[] = [];
  const stack: {
    index: number;
    runs: TextRun[];
    next: number;
    children: number;
  }[] = [];
  for (let index = start; index < entries.length; index++) {
    const field = entries[index];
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

// Only unqualified Segmente/(Segment/)?(Grundk|Segk)/(field_sub/)*field
// is official. An extension subtree cannot re-enter this grammar.
export const groupFindokOccurrences = (occurrences: FindokOccurrence[]) => {
  const groups: FindokField[][] = [];
  const segments: FindokField[][] = [];
  const headerFields: FindokField[] = [];
  const segmentFields: FindokField[] = [];
  const contexts: (Context | undefined)[] = [];
  const names = new Set<string>();
  const parents = new Set(occurrences.map((field) => field.parent));
  for (const [index, occurrence] of occurrences.entries()) {
    const { parent, name, namespaceIndex } = occurrence;
    const owner = parent === null ? undefined : contexts[parent];
    let context: Context | undefined;
    let key = name;
    if (namespaceIndex === null) {
      if (parent === null && name === ROOT) {
        context = { type: "root" };
      } else if (owner?.type === "root" && name === SEGMENT) {
        context = { type: "segment" };
      } else if (
        (owner?.type === "root" || owner?.type === "segment") &&
        (name === HEADER || name === BODY)
      ) {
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
        key = `${group.name}/${name}`;
        if (name.endsWith(SUFFIX)) {
          const base = name.slice(0, -SUFFIX.length);
          if (repeated === null || repeated === base) {
            context = { type: "group", group, repeated: base };
          }
        } else if (repeated === null || repeated === name) {
          const field = {
            localName: name,
            value: subtreeText(occurrences, index),
          };
          names.add(key);
          group.fields.push(field);
          group.ordered.push(field);
        }
      }
    }
    contexts.push(context);
    if (
      (!context && !parents.has(index)) ||
      occurrence.text.type === "present"
    ) {
      names.add(key);
    }
    for (const attribute of occurrence.attributes) {
      names.add(`${key}/@${attribute.name}`);
    }
  }
  return { groups, segments, headerFields, segmentFields, names: [...names] };
};
