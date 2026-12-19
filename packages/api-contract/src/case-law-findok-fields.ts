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

type Scalar = {
  readonly attributes: readonly {
    readonly name: string;
    readonly value: string;
  }[];
  readonly localName: string;
  readonly textContent: string | null;
};

export type FindokXmlField = Scalar & {
  readonly type: "known" | "extension";
};

type XmlElement = Scalar & {
  readonly prefix: string | null;
  readonly namespaceURI: string | null;
  readonly children: readonly XmlElement[];
  readonly childNodes: readonly {
    readonly nodeType: number;
    readonly nodeValue: string | null;
  }[];
};

const INVALID_SHAPE = { type: "invalid", reason: "invalid-shape" } as const;
const REPETITION_SUFFIX = "_sub";
const TEXT_NODE = 3;
const CDATA_SECTION_NODE = 4;
const fieldsByGroup = {
  Grundk: [
    ...Object.values(FINDOK_ENVELOPE_FIELDS),
    ...Object.values(FINDOK_FISCAL_FIELDS),
  ],
  Segk: Object.values(FINDOK_SEGMENT_FIELDS),
} as const;

const hasDirectText = (node: XmlElement) =>
  node.childNodes.some(
    (child) =>
      (child.nodeType === TEXT_NODE || child.nodeType === CDATA_SECTION_NODE) &&
      (child.nodeValue ?? "").trim() !== "",
  );

// Depth-first traversal with an explicit stack keeps repeated fields in
// document order without using the JS call stack for publisher-controlled depth.
const unwrapFields = (group: XmlElement, allowed: readonly string[]) => {
  const fields: FindokXmlField[] = [];
  const pending = group.children.toReversed();
  while (pending.length > 0) {
    const node = pending.pop();
    if (
      !node ||
      node.prefix !== null ||
      node.namespaceURI !== group.namespaceURI
    ) {
      return INVALID_SHAPE;
    }
    if (node.localName.endsWith(REPETITION_SUFFIX)) {
      if (node.children.length === 0 || hasDirectText(node)) {
        return INVALID_SHAPE;
      }
      for (const child of node.children.toReversed()) {
        pending.push(child);
      }
    } else {
      if (node.children.length !== 0) {
        return INVALID_SHAPE;
      }
      fields.push({
        type: allowed.includes(node.localName) ? "known" : "extension",
        localName: node.localName,
        textContent: node.textContent,
        attributes: node.attributes.map(({ name, value }) => ({ name, value })),
      });
    }
  }
  return { type: "present", fields } as const;
};

// The raw retention check and the decision reader share only the XML
// structure. Each independently selects and interprets the publisher text.
export const readFindokGroups = (root: XmlElement) => {
  if (
    root.localName !== "Segmente" ||
    root.prefix !== null ||
    hasDirectText(root)
  ) {
    return INVALID_SHAPE;
  }
  const groups: FindokXmlField[][] = [];
  const segments: FindokXmlField[][] = [];
  for (const container of root.children) {
    if (
      container.prefix !== null ||
      container.namespaceURI !== root.namespaceURI ||
      hasDirectText(container)
    ) {
      return INVALID_SHAPE;
    }
    const nodes =
      container.localName === "Segment" ? container.children : [container];
    if (nodes.length === 0) {
      return INVALID_SHAPE;
    }
    for (const node of nodes) {
      const name = node.localName;
      if (
        (name !== "Grundk" && name !== "Segk") ||
        node.prefix !== null ||
        node.namespaceURI !== root.namespaceURI ||
        hasDirectText(node)
      ) {
        return INVALID_SHAPE;
      }
      const result = unwrapFields(node, fieldsByGroup[name]);
      if (result.type === "invalid") {
        return result;
      }
      const destination = name === "Grundk" ? groups : segments;
      destination.push(result.fields);
    }
  }
  if (groups.length === 0 && segments.length === 0) {
    return INVALID_SHAPE;
  }
  return { type: "present", groups, segments } as const;
};
