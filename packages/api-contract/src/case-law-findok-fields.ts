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
  path: string;
  parent: number | null;
  name: string;
  localName: string;
  attributes: { name: string; value: string }[];
  text: { type: "blank" | "present"; runs: TextRun[] };
};

type PendingElement = {
  node: XmlElement;
  path: string;
  parent: number | null;
};

// A run's offset counts element children. Comments and instructions neither
// contribute characters nor split a run. Keep whitespace even on blank nodes.
export const readFindokOccurrences = (root: XmlElement) => {
  const occurrences: FindokOccurrence[] = [];
  const pending: PendingElement[] = [
    { node: root, path: root.tagName, parent: null },
  ];
  for (let item = pending.pop(); item; item = pending.pop()) {
    const { node, path, parent } = item;
    const index = occurrences.length;
    const ordinals = new Map<string, number>();
    const children: PendingElement[] = [];
    const runs: TextRun[] = [];
    for (const child of node.childNodes) {
      if (child.nodeType === ELEMENT) {
        const element = node.children[children.length];
        const name = element.tagName;
        const ordinal = (ordinals.get(name) ?? 0) + 1;
        ordinals.set(name, ordinal);
        children.push({
          node: element,
          parent: index,
          path: `${path}/${name}[${ordinal}]`,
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
      path,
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
  return occurrences;
};

// A field belongs to its nearest publisher group, regardless of wrapper names.
export const groupFindokOccurrences = (occurrences: FindokOccurrence[]) => {
  const groups: FindokOccurrence[][] = [];
  const segments: FindokOccurrence[][] = [];
  const headerFields: FindokOccurrence[] = [];
  const segmentFields: FindokOccurrence[] = [];
  type Owner = {
    name: string;
    fields: FindokOccurrence[];
    ordered: FindokOccurrence[];
  };
  const owners: (Owner | undefined)[] = [];
  const names = new Set<string>();
  const parents = new Set(occurrences.map((field) => field.parent));
  for (const [index, occurrence] of occurrences.entries()) {
    const { localName, parent, name } = occurrence;
    const owner = parent === null ? undefined : owners[parent];
    let key = name;
    if (localName === "Grundk" || localName === "Segk") {
      const fields: FindokOccurrence[] = [];
      const header = localName === "Grundk";
      const destination = header ? groups : segments;
      destination.push(fields);
      owners.push({
        name: localName,
        fields,
        ordered: header ? headerFields : segmentFields,
      });
    } else {
      if (owner) {
        owner.fields.push(occurrence);
        owner.ordered.push(occurrence);
        key = `${owner.name}/${name}`;
      }
      owners.push(owner);
      // The coverage contract uses stable names across records. The full
      // inventory retains ordinal paths, including structural elements.
      if (!parents.has(index) || occurrence.text.type === "present") {
        names.add(key);
      }
    }
    for (const attribute of occurrence.attributes) {
      names.add(`${key}/@${attribute.name}`);
    }
  }
  return { groups, segments, headerFields, segmentFields, names: [...names] };
};

export const findokFieldText = (field: FindokOccurrence) =>
  field.text.runs.map((run) => run.value).join("");
