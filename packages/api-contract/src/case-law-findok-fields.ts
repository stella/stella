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
const SHORT_PREFIX_BYTES = 48;
const OVER_BUDGET = { type: "invalid", reason: "over-budget" } as const;

const memberBudget = (xml: string, hash: (text: string) => string) => {
  const encoder = new TextEncoder();
  const limit = encoder.encode(xml).byteLength * FINDOK_MEMBER_FACTOR;
  let spent = 0;
  let occurrenceBytes = 0;
  const charge = (units: number) => {
    if (units > limit - spent) {
      return false;
    }
    spent += units;
    return true;
  };
  // Each serialized array item includes its separator. Delimiters and
  // property names are charged once at the start of the member.
  const emit = (value: unknown) =>
    charge(encoder.encode(JSON.stringify(value)).byteLength + 1);
  const occurrence = (value: FindokOccurrence) => {
    const bytes = encoder.encode(JSON.stringify(value)).byteLength;
    if (!charge(bytes + 1)) {
      return false;
    }
    occurrenceBytes += bytes;
    return true;
  };
  return {
    charge,
    emit,
    occurrence,
    hash,
    usage: () => ({ spent, limit, occurrenceBytes }),
  };
};

type Budget = ReturnType<typeof memberBudget>;

// A run's offset counts element children. Comments and instructions neither
// contribute characters nor split a run. Keep whitespace even on blank nodes.
const walkMember = (root: XmlElement, budget: Budget) => {
  if (
    !budget.emit({ occurrences: [], namespaces: [], names: [], prefixes: [] })
  ) {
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
    if (!budget.emit(uri)) {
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
        FIELD_PASSES + 5 * childNodes.length + 3 * attributes.length,
      )
    ) {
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
        const element = elements[children.length];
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
    if (!budget.occurrence(occurrence)) {
      return OVER_BUDGET;
    }
    occurrences.push(occurrence);
    for (const child of children.toReversed()) {
      pending.push(child);
    }
  }
  const grouped = groupFindokOccurrences(occurrences, budget);
  if (grouped.type === "invalid") {
    return grouped;
  }
  return { ...grouped, occurrences, namespaces: [...namespaces.keys()] };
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
const groupFindokOccurrences = (
  occurrences: FindokOccurrence[],
  budget: Budget,
) => {
  if (!budget.charge(occurrences.length)) {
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
      if (!budget.emit(key)) {
        return undefined;
      }
      id = budget.hash(key);
      prefixes.set(key, id);
    }
    return `#${id}`;
  };
  const groups: FindokField[][] = [];
  const segments: FindokField[][] = [];
  const headerFields: FindokField[] = [];
  const segmentFields: FindokField[] = [];
  const contexts: (Context | undefined)[] = [];
  const names = new Set<string>();
  const add = (name: string) => {
    if (names.has(name)) {
      return true;
    }
    if (!budget.emit(name)) {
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
    if (!budget.charge(1)) {
      return OVER_BUDGET;
    }
    const { parent, name, namespaceIndex } = occurrence;
    const owner = parent === null ? undefined : contexts[parent];
    let context: Context | undefined;
    let key = name;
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
          const value = subtreeText(occurrences, index, budget);
          official = true;
          if (value === undefined) {
            return OVER_BUDGET;
          }
          const field = { localName: name, value };
          group.fields.push(field);
          group.ordered.push(field);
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
    names: [...names],
    prefixes: [...prefixes.keys()],
  };
};

export const readFindokOccurrences = (
  root: XmlElement,
  xml: string,
  hash: (text: string) => string,
) => {
  const budget = memberBudget(xml, hash);
  const entry = walkMember(root, budget);
  return { entry, usage: budget.usage() };
};
