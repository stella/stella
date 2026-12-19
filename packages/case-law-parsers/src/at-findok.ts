// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
import { panic, Result } from "better-result";
import { type Element as XmlElement, parseXmlDocument } from "slimdom";

// parser-output-unchanged: uses parseIntegerToken/parseDecimalToken from @stll/agent-input/numeric-token; parsed values unchanged.
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { DecisionTextFidelity } from "@stll/api-contract/case-law-text-field";
import { PROVISION_LINK_CAPABILITIES } from "@stll/api-contract/provision-link-capability";
import {
  type AtPrintedLine,
  readAtDecisionRoles,
} from "@stll/case-law-parsers/at-decision-regions";
import { ParseXmlError } from "@stll/case-law-parsers/parse-xml-error";
// parser-output-unchanged: keeps the same tagged XML rejection in the parser-owned pure module.
import { sanitizeUrl } from "@stll/case-law-parsers/sanitize-url";
import {
  inlinesToPlainText,
  isExcludedHtmlTag,
  visibleHtmlText,
  walkInlines,
} from "@stll/case-law-parsers/shared-inlines";
// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
/** Parse Findok's decision XML envelope and embedded publisher XHTML. */
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import { type AnyNode, type Element, isTag, isText } from "@stll/html/nodes";
// parser-output-unchanged: imports the document AST from its package owner
import type { Block, DocumentAst, Inline } from "@stll/legal-ast/document-ast";

import { compareTextFidelity, normalizeInlineLayout } from "./at-ris-markup";

export type ParseFindokDecisionInput = {
  caseNumber: string;
  court: string;
  decisionDate: string;
  decisionType: string;
  sourceDocumentId: string;
  sourceUrl: string;
  xml: string;
};

export type ParseFindokDecisionOutput = ReturnType<
  typeof fiscalProjection<"decision">
> & {
  documentAst: DocumentAst;
  fulltext: string;
  /** Set when the text read differs from what the publisher printed. */
  textFidelity: DecisionTextFidelity | undefined;
};

/**
 * The document envelope's own fields, beside the XHTML it wraps.
 *
 * Read as a record rather than as loose arguments: they are a dozen values of
 * one publisher structure, and the adapter stores them under keys of its own.
 */
type FindokEnvelopeFields = {
  readonly headings: string[];
  readonly lastChangedAt: string | undefined;
  readonly officiallyPublished: string | undefined;
  readonly originalCaseNumber: string | undefined;
  readonly publishedAt: string | undefined;
  readonly validUntil: string | undefined;
  readonly versionNumber: string | undefined;
  readonly globalId: string | undefined;
};

/**
 * One headnote document of the same archive.
 *
 * The ministry files the legal sentences of a decision as a second XML beside
 * its text, in the same envelope but with a body element of its own: the
 * sentence is `txtascii`, and a reader looking for the `txt` the decision
 * text uses finds nothing.
 */
type ReadableHeadnotes = ReturnType<typeof fiscalProjection<"headnote">> & {
  readonly headnoteNumbers: string[];
  readonly legalSentence: string | undefined;
};

export type ParseFindokHeadnotesOutput =
  | ReadableHeadnotes
  | {
      fiscalFields: Exclude<
        ReturnType<typeof entryEnvelope>,
        { type: "present" }
      >;
      legalSentence?: never;
      headnoteNumbers?: never;
      keywords?: never;
      references?: never;
      subjectCodes?: never;
      statutes?: never;
      envelope?: never;
    };

const normalizedText = (text: string): string =>
  text
    .replace(/\u00a0/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

const fieldText = (element: XmlElement) => element.textContent ?? "";
const nonblankTexts = (fields: XmlElement[], ...names: string[]) =>
  fields
    .filter((field) => names.includes(field.localName))
    .map((field) => normalizedText(fieldText(field)))
    .filter((text) => text !== "");
const firstNonblankText = (fields: XmlElement[], name: string) =>
  nonblankTexts(fields, name).at(0);
const distinctTexts = (fields: XmlElement[], ...names: string[]) => [
  ...new Set(nonblankTexts(fields, ...names)),
];

export const FINDOK_SEGMENT_TEXT = {
  text: "txt",
  sentence: "txtascii",
} as const;

const SEGMENT_FIELDS = {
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

const ENVELOPE_FIELDS = {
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

const FISCAL_FIELDS = {
  subjects: "matbez_erf",
  terms: "fachaus_erf",
  subjectCodes: "matnr_erf",
  references: "vgesamt_erf",
  referenceSources: "vquelle_erf",
  statutes: "ngesamt_erf",
  headings: "uebersex_net",
} as const;

const unresolvedReference = (text: string) =>
  ({
    text,
    resolution: {
      type: "unresolved",
      jurisdiction: "AUT",
      reason: PROVISION_LINK_CAPABILITIES.AUT.reason,
    },
  }) as const;

const MIN_XML_BYTES = 3;
const ENTRY_FAILURE = {
  DTD: "doctype-not-allowed",
  TOO_SMALL: "too-small",
  SYNTAX: "invalid-syntax",
  SHAPE: "invalid-shape",
} as const;

// A DTD can materialize attributes before the DOM exists. Scan only the
// prolog, advancing past entire comments and processing instructions.
const hasXmlDoctype = (xml: string): boolean => {
  let offset = 0;
  while (offset < xml.length) {
    const start = xml.indexOf("<", offset);
    if (start === -1) {
      return false;
    }
    if (xml.startsWith("<!--", start)) {
      const end = xml.indexOf("-->", start + 4);
      if (end === -1) {
        return false;
      }
      offset = end + 3;
      continue;
    }
    if (xml.startsWith("<?", start)) {
      const end = xml.indexOf("?>", start + 2);
      if (end === -1) {
        return false;
      }
      offset = end + 2;
      continue;
    }
    return xml.startsWith("<!DOCTYPE", start);
  }
  return false;
};

const entryEnvelope = (xml: string) => {
  if (
    xml.trim() === "" ||
    (xml.length < MIN_XML_BYTES &&
      new TextEncoder().encode(xml).byteLength < MIN_XML_BYTES)
  ) {
    return { type: "invalid", reason: ENTRY_FAILURE.TOO_SMALL } as const;
  }
  if (hasXmlDoctype(xml)) {
    return { type: "invalid", reason: ENTRY_FAILURE.DTD } as const;
  }
  const parsed = Result.try(() => parseXmlDocument(xml));
  if (parsed.isErr()) {
    return { type: "invalid", reason: ENTRY_FAILURE.SYNTAX } as const;
  }
  const root = parsed.value.documentElement;
  // The XML selectors below match unqualified names. Reject prefixed
  // descendants too, including a prefixed child in an otherwise valid group.
  if (
    !root ||
    root.prefix !== null ||
    Array.from(root.getElementsByTagNameNS("*", "*")).some(
      (node) => node.prefix !== null || node.namespaceURI !== root.namespaceURI,
    )
  ) {
    return { type: "invalid", reason: ENTRY_FAILURE.SHAPE } as const;
  }
  if (root.childElementCount === 0 && !root.textContent?.trim()) {
    return root.localName === "root" || root.localName === "Segmente"
      ? ({ type: "empty" } as const)
      : ({ type: "invalid", reason: ENTRY_FAILURE.SHAPE } as const);
  }
  if (root.localName !== "Segmente") {
    return { type: "invalid", reason: ENTRY_FAILURE.SHAPE } as const;
  }
  const groups = root
    .getElementsByTagNameNS(root.namespaceURI, "Grundk")
    .map(groupFields);
  const segments = root
    .getElementsByTagNameNS(root.namespaceURI, "Segk")
    .map(groupFields);
  if (groups.length === 0 && segments.length === 0) {
    return { type: "invalid", reason: ENTRY_FAILURE.SHAPE } as const;
  }
  return { type: "present", groups, segments } as const;
};

type FiscalEntry = Extract<
  ReturnType<typeof entryEnvelope>,
  { type: "present" }
>;

// Only publisher field elements and the children of repetition wrappers
// participate. Comments and processing instructions never become fields.
const groupFields = (group: XmlElement) =>
  group.children.flatMap((element) =>
    element.localName.endsWith("_sub") ? element.children : [element],
  );
const named = (fields: XmlElement[], name: string) =>
  fields.filter((element) => element.localName === name);

const literal = (text: string) => ({ text });
const missing = { type: "missing" } as const;

const collected = <Value>(values: Value[]) =>
  values.length === 0 ? missing : ({ type: "present", values } as const);

const fiscalProjection = <Origin extends "decision" | "headnote">(
  entry: FiscalEntry,
  origin: Origin,
) => {
  const occurrences = <Value>(
    elements: XmlElement[],
    project: (text: string) => Value,
  ) =>
    elements.map((element) => {
      const text = fieldText(element);
      return normalizedText(text) === ""
        ? ({ type: "blank" } as const)
        : ({ type: "present", ...project(text) } as const);
    });
  const read = <Value>(
    elements: XmlElement[],
    project: (text: string) => Value,
  ) => {
    const values = occurrences(elements, project);
    if (values.length === 0) {
      return missing;
    }
    return values.some((value) => value.type === "present")
      ? ({ type: "present", values } as const)
      : ({ type: "blank", values } as const);
  };
  // Each Grundk restarts the parallel lists. Zip before filtering, retaining
  // both blank slots and an unmatched tail on either side.
  const groups = entry.groups.map((group) => {
    const entries = occurrences(
      named(group, FISCAL_FIELDS.references),
      unresolvedReference,
    );
    const labels = occurrences(
      named(group, FISCAL_FIELDS.referenceSources),
      literal,
    );
    const references = Array.from(
      { length: Math.max(entries.length, labels.length) },
      (_, index) => ({
        reference: entries.at(index) ?? missing,
        source: labels.at(index) ?? missing,
      }),
    );
    return {
      envelope: {
        appdat: read(named(group, ENVELOPE_FIELDS.appdat), literal),
        appdatbis: read(named(group, ENVELOPE_FIELDS.appdatbis), literal),
        av_veroeffentlicht: read(
          named(group, ENVELOPE_FIELDS.av_veroeffentlicht),
          literal,
        ),
        behoerde: read(named(group, ENVELOPE_FIELDS.behoerde), literal),
        betreff: read(named(group, ENVELOPE_FIELDS.betreff), literal),
        doktyptxt: read(named(group, ENVELOPE_FIELDS.doktyptxt), literal),
        ecli: read(named(group, ENVELOPE_FIELDS.ecli), literal),
        erstfass: read(named(group, ENVELOPE_FIELDS.erstfass), literal),
        fsgnr: read(named(group, ENVELOPE_FIELDS.fsgnr), literal),
        gid: read(named(group, ENVELOPE_FIELDS.gid), literal),
        gz: read(named(group, ENVELOPE_FIELDS.gz), literal),
        lastchangedat: read(
          named(group, ENVELOPE_FIELDS.lastchangedat),
          literal,
        ),
        stammnr: read(named(group, ENVELOPE_FIELDS.stammnr), literal),
        vadat: read(named(group, ENVELOPE_FIELDS.vadat), literal),
      },
      subjects: read(named(group, FISCAL_FIELDS.subjects), literal),
      terms: read(named(group, FISCAL_FIELDS.terms), literal),
      subjectCodes: read(named(group, FISCAL_FIELDS.subjectCodes), literal),
      references: collected(references),
      statutes: read(named(group, FISCAL_FIELDS.statutes), unresolvedReference),
      headings: read(named(group, FISCAL_FIELDS.headings), literal),
    };
  });
  const segments = entry.segments.map((segment) => {
    const field = (name: string) => read(named(segment, name), literal);
    // The raw member holds the original body. Track every slot without
    // copying XHTML or whole sentences into searchable metadata.
    const body = (name: string) => read(named(segment, name), () => ({}));

    return {
      statutes: read(
        named(segment, SEGMENT_FIELDS.ngesamt),
        unresolvedReference,
      ),
      dok_fassungsnr: field(SEGMENT_FIELDS.dok_fassungsnr),
      dokformat: field(SEGMENT_FIELDS.dokformat),
      fsgnr: field(SEGMENT_FIELDS.fsgnr),
      gid: field(SEGMENT_FIELDS.gid),
      id_multifassung: field(SEGMENT_FIELDS.id_multifassung),
      inkraftbis: field(SEGMENT_FIELDS.inkraftbis),
      inkraftvon: field(SEGMENT_FIELDS.inkraftvon),
      keinrs: field(SEGMENT_FIELDS.keinrs),
      korrdat: field(SEGMENT_FIELDS.korrdat),
      lastchangedat: field(SEGMENT_FIELDS.lastchangedat),
      neuzdat: field(SEGMENT_FIELDS.neuzdat),
      rsnr: field(SEGMENT_FIELDS.rsnr),
      [SEGMENT_FIELDS.text]: body(SEGMENT_FIELDS.text),
      [SEGMENT_FIELDS.sentence]: body(SEGMENT_FIELDS.sentence),
      segbez: field(SEGMENT_FIELDS.segbez),
      segnr2: field(SEGMENT_FIELDS.segnr2),
      stammnr: field(SEGMENT_FIELDS.stammnr),
      uebersex_net: field(SEGMENT_FIELDS.uebersex_net),
    };
  });
  const fields = entry.groups.flat();
  return {
    envelope: envelopeFields(fields),
    ecli: firstNonblankText(fields, ENVELOPE_FIELDS.ecli),
    betreff: firstNonblankText(fields, ENVELOPE_FIELDS.betreff),
    keywords: distinctTexts(
      fields,
      FISCAL_FIELDS.subjects,
      FISCAL_FIELDS.terms,
    ),
    subjectCodes: distinctTexts(fields, FISCAL_FIELDS.subjectCodes),
    references: distinctTexts(fields, FISCAL_FIELDS.references),
    statutes: [
      ...new Set([
        ...nonblankTexts(fields, FISCAL_FIELDS.statutes),
        ...nonblankTexts(entry.segments.flat(), SEGMENT_FIELDS.ngesamt),
      ]),
    ],
    fiscalFields: {
      type: "present" as const,
      origin,
      groups: collected(groups),
      segments: collected(segments),
    },
  };
};

// A fiscal envelope can still be readable when there is no decision XHTML.
export const parseFindokFiscalEntry = (
  xml: string,
  origin: "headnote" | "decision",
) => projectEntry(entryEnvelope(xml), origin);

const projectEntry = (
  entry: ReturnType<typeof entryEnvelope>,
  origin: "headnote" | "decision",
) =>
  entry.type === "present"
    ? fiscalProjection(entry, origin)
    : {
        fiscalFields: entry,
        envelope: undefined,
        ecli: undefined,
        betreff: undefined,
        keywords: undefined,
        references: undefined,
        subjectCodes: undefined,
        statutes: undefined,
      };

const headingLevel = (element: Element): 1 | 2 | 3 => {
  const raw = parseIntegerToken(element.tagName.slice(1)).unwrapOr(3);
  if (raw <= 1) {
    return 1;
  }
  return raw === 2 ? 2 : 3;
};

export const listFindokDocumentFields = (xml: string) => {
  const entry = entryEnvelope(xml);
  if (entry.type !== "present") {
    return entry;
  }
  const names = new Set<string>();
  for (const field of entry.groups.flat()) {
    names.add(`Grundk/${field.localName}`);
  }
  for (const field of entry.segments.flat()) {
    names.add(`Segk/${field.localName}`);
  }
  return { type: "present", names: [...names] } as const;
};

const envelopeFields = (fields: XmlElement[]): FindokEnvelopeFields => ({
  headings: distinctTexts(fields, FISCAL_FIELDS.headings),
  lastChangedAt: firstNonblankText(fields, ENVELOPE_FIELDS.lastchangedat),
  officiallyPublished: firstNonblankText(
    fields,
    ENVELOPE_FIELDS.av_veroeffentlicht,
  ),
  originalCaseNumber: firstNonblankText(fields, ENVELOPE_FIELDS.erstfass),
  publishedAt: firstNonblankText(fields, ENVELOPE_FIELDS.vadat),
  validUntil: firstNonblankText(fields, ENVELOPE_FIELDS.appdatbis),
  versionNumber: firstNonblankText(fields, ENVELOPE_FIELDS.fsgnr),
  globalId: firstNonblankText(fields, ENVELOPE_FIELDS.gid),
});

/**
 * Read the headnote document the archive carries beside the decision text.
 *
 * A `legalSentence` of `undefined` is an entry this parser could not read,
 * not a decision the ministry wrote no sentence for: the entry exists because
 * headnotes were filed, so the caller states the difference on the row rather
 * than storing silence.
 */
export const parseFindokHeadnoteXml = (
  xml: string,
): ParseFindokHeadnotesOutput => {
  const entry = entryEnvelope(xml);
  if (entry.type !== "present") {
    return { fiscalFields: entry };
  }
  const fields = entry.segments.flat();
  const sentences = nonblankTexts(fields, SEGMENT_FIELDS.sentence);
  return {
    headnoteNumbers: distinctTexts(fields, SEGMENT_FIELDS.rsnr),
    legalSentence: sentences.length === 0 ? undefined : sentences.join("\n\n"),
    ...fiscalProjection(entry, "headnote"),
  };
};

export const parseFindokDecisionXml = (
  input: ParseFindokDecisionInput,
): Result<ParseFindokDecisionOutput, ParseXmlError> =>
  readDecision(input, entryEnvelope(input.xml));

export const readFindokDecisionEntry = (input: ParseFindokDecisionInput) => {
  const entry = entryEnvelope(input.xml);
  const result = readDecision(input, entry);
  return result.isOk()
    ? ({ type: "full", value: result.value } as const)
    : ({ type: "partial", value: projectEntry(entry, "decision") } as const);
};

const readDecision = (
  input: ParseFindokDecisionInput,
  entry: ReturnType<typeof entryEnvelope>,
): Result<ParseFindokDecisionOutput, ParseXmlError> => {
  if (entry.type !== "present") {
    return Result.err(
      new ParseXmlError({
        message:
          entry.type === "empty"
            ? "Findok XML has no embedded decision XHTML"
            : "Invalid Findok decision envelope",
        cause: undefined,
      }),
    );
  }
  const xhtmlSegments = named(entry.segments.flat(), SEGMENT_FIELDS.text)
    .map(fieldText)
    .filter((xhtml) => normalizedText(xhtml) !== "");
  if (xhtmlSegments.length === 0) {
    return Result.err(
      new ParseXmlError({
        message: "Findok XML has no embedded decision XHTML",
        cause: undefined,
      }),
    );
  }

  const blocks: Block[] = [];
  let blockIndex = 0;
  let printed = "";
  const inlinesOf = (document: cheerio.CheerioAPI, node: AnyNode): Inline[] => {
    const inlines = normalizeInlineLayout(
      walkInlines(document, document(node), {
        sanitizeHref: sanitizeUrl,
        superscripts: true,
      }),
    );
    return inlines;
  };
  const appendParagraph = (inlines: Inline[]): void => {
    if (inlines.length === 0) {
      return;
    }
    blockIndex += 1;
    blocks.push({
      id: `b${blockIndex}`,
      anchorId: `p-${blockIndex}`,
      type: "paragraph",
      inlines,
      plainText: inlinesToPlainText(inlines),
    });
  };

  const appendNode = (node: AnyNode, document: cheerio.CheerioAPI): void => {
    if (!isTag(node)) {
      if (isText(node)) {
        appendParagraph(
          normalizeInlineLayout([{ type: "text", text: node.data }]),
        );
      }
      return;
    }
    // A script or style prints nothing; the inline walk only skips nested ones.
    if (isExcludedHtmlTag(node.tagName.toLowerCase())) {
      return;
    }
    if (/^h[1-6]$/u.test(node.tagName)) {
      const inlines = inlinesOf(document, node);
      if (inlines.length === 0) {
        return;
      }
      blockIndex += 1;
      blocks.push({
        id: `b${blockIndex}`,
        anchorId: `h-${blockIndex}`,
        type: "heading",
        level: headingLevel(node),
        role: blockIndex === 1 ? "decision-title" : "section-heading",
        inlines,
        plainText: inlinesToPlainText(inlines),
      });
      return;
    }
    if (
      node.tagName === "p" ||
      node.tagName === "li" ||
      document(node).find("h1, h2, h3, h4, h5, h6, p, li").length === 0
    ) {
      appendParagraph(inlinesOf(document, node));
      return;
    }
    document(node)
      .contents()
      .each((_, child) => {
        appendNode(child, document);
      });
  };

  for (const xhtml of xhtmlSegments) {
    const document = load(xhtml);
    const body = document("body").first();
    if (body.length === 0 || normalizedText(visibleHtmlText(body)) === "") {
      return Result.err(
        new ParseXmlError({
          message: "Findok embedded XHTML has no decision text",
          cause: undefined,
        }),
      );
    }

    printed += visibleHtmlText(body);
    body.contents().each((_, node) => {
      appendNode(node, document);
    });
  }

  if (blocks.length === 0) {
    return Result.err(
      new ParseXmlError({
        message: "Findok decision produced no document blocks",
        cause: undefined,
      }),
    );
  }

  // Findok labels no part of the decision: its roles are what the court
  // printed, read over the whole decision.
  const roles = readAtDecisionRoles(
    blocks.map((block): AtPrintedLine => {
      switch (block.type) {
        case "heading": {
          return { type: "heading", text: block.plainText };
        }
        case "paragraph": {
          return { type: "paragraph", text: block.plainText, section: "text" };
        }
        case "table":
        case "image": {
          // Findok's reader emits neither; a block with no text is no line.
          return { type: "field" };
        }
        default: {
          block satisfies never;
          return panic("Unhandled Findok block type");
        }
      }
    }),
    [input.caseNumber],
  );
  for (const [index, block] of blocks.entries()) {
    const role = roles[index];
    if (block.type === "paragraph" && role !== undefined) {
      blocks[index] = { ...block, role };
    }
  }

  const textFidelity = compareTextFidelity(
    printed,
    blocks.map((block) => block.plainText).join(""),
  );
  const fiscal = fiscalProjection(entry, "decision");
  return Result.ok({
    ...fiscal,
    documentAst: {
      version: 1,
      source: {
        system: "findok.bmf.gv.at",
        documentId: input.sourceDocumentId,
        webUrl: input.sourceUrl,
        printUrl: input.sourceUrl,
      },
      metadata: {
        caseNumber: input.caseNumber,
        ecli: fiscal.ecli ?? null,
        court: input.court,
        decisionDate: input.decisionDate,
        decisionType: input.decisionType,
        keywords: fiscal.keywords,
        statutes: fiscal.statutes,
      },
      blocks,
    },
    fulltext: blocks.map((block) => block.plainText).join("\n\n"),
    textFidelity,
  });
};
