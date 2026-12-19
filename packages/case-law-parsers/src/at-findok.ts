// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
import { panic, Result } from "better-result";
import { parseXmlDocument } from "slimdom";

// parser-output-unchanged: uses parseIntegerToken/parseDecimalToken from @stll/agent-input/numeric-token; parsed values unchanged.
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  FINDOK_ENVELOPE_FIELDS as ENVELOPE_FIELDS,
  FINDOK_FISCAL_FIELDS as FISCAL_FIELDS,
  FINDOK_SEGMENT_FIELDS as SEGMENT_FIELDS,
  type FindokField as XmlElement,
  type FindokOccurrence,
  readFindokOccurrences,
} from "@stll/api-contract/case-law-findok-fields";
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
import { sha256Hex } from "@stll/sha256/bun";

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

const nonblankTexts = (fields: XmlElement[], ...names: string[]) =>
  fields
    .filter((field) => names.includes(field.localName))
    .map((field) => normalizedText(field.value))
    .filter((text) => text !== "");
const firstNonblankText = (fields: XmlElement[], name: string) =>
  nonblankTexts(fields, name).at(0);
const distinctTexts = (fields: XmlElement[], ...names: string[]) => [
  ...new Set(nonblankTexts(fields, ...names)),
];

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
  if (!root) {
    return { type: "invalid", reason: ENTRY_FAILURE.SYNTAX } as const;
  }
  const { entry, usage } = readFindokOccurrences(root, xml, sha256Hex);
  if (entry.type === "invalid") {
    return entry;
  }
  const { occurrences, namespaces } = entry;
  if (
    occurrences.length === 1 &&
    occurrences[0].attributes.length === 0 &&
    occurrences[0].text.type === "blank"
  ) {
    return {
      type: "empty",
      ...storedInventory(occurrences, namespaces),
    } as const;
  }
  return { ...entry, usage };
};

type FiscalEntry = Extract<
  ReturnType<typeof entryEnvelope>,
  { type: "present" }
>;

const named = (fields: XmlElement[], name: string) =>
  fields.filter((element) => element.localName === name);

const literal = (text: string) => ({ text });
const missing = { type: "missing" } as const;

const collected = <Value>(values: Value[]) =>
  values.length === 0 ? missing : ({ type: "present", values } as const);

// The plain-text metadata boundary trims whitespace and strips embedded
// markup. Encode only the lossless inventory, keeping searchable fields plain.
const storedInventory = (
  occurrences: FindokOccurrence[],
  namespaces: string[],
) => ({
  encoding: "percent" as const,
  namespaces: namespaces.map((uri) => encodeURIComponent(uri)),
  occurrences: occurrences.map((field) => ({
    ...field,
    attributes: field.attributes.map(({ name, value }) => ({
      name,
      value: encodeURIComponent(value),
    })),
    text: {
      type: field.text.type,
      runs: field.text.runs.map(({ beforeChild, value }) => ({
        beforeChild,
        value: encodeURIComponent(value),
      })),
    },
  })),
});

const fiscalProjection = <Origin extends "decision" | "headnote">(
  entry: FiscalEntry,
  origin: Origin,
) => {
  const occurrences = <Value>(
    elements: XmlElement[],
    project: (text: string) => Value,
  ) =>
    elements.map((element) => {
      const text = element.value;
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
    // The occurrence list already holds the publisher text.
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
  const fields = entry.headerFields;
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
        ...nonblankTexts(entry.segmentFields, SEGMENT_FIELDS.ngesamt),
      ]),
    ],
    fiscalFields: {
      type: "present" as const,
      origin,
      ...storedInventory(entry.occurrences, entry.namespaces),
      groups: collected(groups),
      segments: collected(segments),
    },
  };
};

const projectMember = <Origin extends "headnote" | "decision">(
  xml: string,
  origin: Origin,
) => {
  const entry = entryEnvelope(xml);
  if (entry.type !== "present") {
    return entry;
  }
  const projection = fiscalProjection(entry, origin);
  const fields = entry.segmentFields;
  const sentences = nonblankTexts(fields, SEGMENT_FIELDS.sentence);
  const headnote = {
    headnoteNumbers: distinctTexts(fields, SEGMENT_FIELDS.rsnr),
    legalSentence: sentences.length === 0 ? undefined : sentences.join("\n\n"),
  };
  // Replace the provisional occurrence charge with the entire serialized
  // projection, including the final stored occurrence representation, once.
  const metadata =
    origin === "decision" ? projection : { ...projection, ...headnote };
  const bytes = new TextEncoder().encode(JSON.stringify(metadata)).byteLength;
  const { spent, occurrenceBytes, limit } = entry.usage;
  if (spent - occurrenceBytes + bytes > limit) {
    return { type: "invalid", reason: "over-budget" } as const;
  }
  return {
    type: "present",
    projection,
    headnote,
    segmentFields: fields,
  } as const;
};

export const parseFindokFiscalEntry = (
  xml: string,
  origin: "headnote" | "decision",
) => projectEntry(projectMember(xml, origin));

const projectEntry = (entry: ReturnType<typeof projectMember>) =>
  entry.type === "present"
    ? entry.projection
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
  return {
    type: entry.type,
    occurrences: entry.occurrences,
    namespaces: entry.namespaces,
    names: entry.names,
    prefixes: entry.prefixes,
  } as const;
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
  const entry = projectMember(xml, "headnote");
  return entry.type === "present"
    ? { ...entry.headnote, ...entry.projection }
    : { fiscalFields: entry };
};

export const parseFindokDecisionXml = (
  input: ParseFindokDecisionInput,
): Result<ParseFindokDecisionOutput, ParseXmlError> =>
  readDecision(input, projectMember(input.xml, "decision"));

export const readFindokDecisionEntry = (input: ParseFindokDecisionInput) => {
  const entry = projectMember(input.xml, "decision");
  const result = readDecision(input, entry);
  return result.isOk()
    ? ({ type: "full", value: result.value } as const)
    : ({ type: "partial", value: projectEntry(entry) } as const);
};

const isParagraph = (node: Element) =>
  node.tagName === "p" || node.tagName === "li";
const isHeading = (node: Element) => /^h[1-6]$/u.test(node.tagName);

const blockAncestors = (roots: AnyNode[]) => {
  // Mark block ancestors once instead of searching each subtree again.
  const hasBlock = new Set<AnyNode>();
  const scan = roots.slice();
  for (let node = scan.pop(); node; node = scan.pop()) {
    if (!isTag(node)) {
      continue;
    }
    if (isParagraph(node) || isHeading(node)) {
      for (
        let parent = node.parent;
        parent && !hasBlock.has(parent);
        parent = parent.parent
      ) {
        hasBlock.add(parent);
      }
    }
    for (const child of node.children) {
      scan.push(child);
    }
  }
  return hasBlock;
};

const readDecision = (
  input: ParseFindokDecisionInput,
  entry: ReturnType<typeof projectMember<"decision">>,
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
  const xhtmlSegments = named(entry.segmentFields, SEGMENT_FIELDS.text)
    .map((field) => field.value)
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

  const appendBody = (document: cheerio.CheerioAPI, roots: AnyNode[]) => {
    const hasBlock = blockAncestors(roots);
    const pending = roots.toReversed();
    for (let node = pending.pop(); node; node = pending.pop()) {
      if (!isTag(node)) {
        if (isText(node)) {
          appendParagraph(
            normalizeInlineLayout([{ type: "text", text: node.data }]),
          );
        }
        continue;
      }
      // A script or style prints nothing; the inline walk only skips nested ones.
      if (isExcludedHtmlTag(node.tagName.toLowerCase())) {
        continue;
      }
      if (isHeading(node)) {
        const inlines = inlinesOf(document, node);
        if (inlines.length === 0) {
          continue;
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
        continue;
      }
      if (isParagraph(node) || !hasBlock.has(node)) {
        appendParagraph(inlinesOf(document, node));
        continue;
      }
      for (const child of node.children.toReversed()) {
        pending.push(child);
      }
    }
  };

  const rendered = Result.try({
    try: () => {
      for (const xhtml of xhtmlSegments) {
        const document = load(xhtml);
        const body = document("body").first();
        const text = visibleHtmlText(body);
        if (normalizedText(text) === "") {
          continue;
        }
        printed += text;
        appendBody(document, body.contents().toArray());
      }
    },
    catch: (cause) =>
      new ParseXmlError({
        message: "Findok embedded XHTML could not be read",
        cause,
      }),
  });
  if (rendered.isErr()) {
    return Result.err(rendered.error);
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
  const fiscal = entry.projection;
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
