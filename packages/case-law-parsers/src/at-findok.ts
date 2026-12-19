// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
import { panic, Result } from "better-result";
import { parseXmlDocument } from "slimdom";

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
  /** The one-line subject the ministry prints over the decision. */
  betreff: string | undefined;
  ecli: string | undefined;
  fulltext: string;
  /** The version bookkeeping and the section headings the envelope states. */
  envelope: FindokEnvelopeFields;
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
  readonly envelope: FindokEnvelopeFields;
  readonly headnoteNumbers: string[];
  readonly legalSentence: string | undefined;
};

export type ParseFindokHeadnotesOutput =
  | ReadableHeadnotes
  | {
      fiscalFields: { type: "empty" } | { type: "invalid" };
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

const optionalText = (
  $: cheerio.CheerioAPI,
  selector: string,
): string | undefined => {
  const text = normalizedText($(selector).first().text());
  return text === "" ? undefined : text;
};

const distinctTexts = ($: cheerio.CheerioAPI, selector: string): string[] => [
  ...new Set(
    $(selector)
      .toArray()
      .map((element) => normalizedText($(element).text()))
      .filter((text) => text !== ""),
  ),
];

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
  segbez: "segbez",
  segnr2: "segnr2",
  stammnr: "stammnr",
  uebersex_net: "uebersex_net",
  ngesamt: "ngesamt",
} as const;

const ENVELOPE_FIELDS = {
  appdat: "Grundk > appdat",
  appdatbis: "Grundk > appdatbis",
  av_veroeffentlicht: "Grundk > av_veroeffentlicht",
  behoerde: "Grundk > behoerde",
  betreff: "Grundk > betreff",
  doktyptxt: "Grundk > doktyptxt",
  ecli: "Grundk > ecli",
  erstfass: "Grundk > erstfass",
  fsgnr: "Grundk > fsgnr",
  gid: "Grundk > gid",
  gz: "Grundk > gz",
  lastchangedat: "Grundk > lastchangedat",
  stammnr: "Grundk > stammnr",
  vadat: "Grundk > vadat",
} as const;

const FISCAL_FIELDS = {
  subjects: "Grundk matbez_erf",
  terms: "Grundk fachaus_erf",
  subjectCodes: "Grundk matnr_erf",
  references: "vgesamt_erf",
  referenceSources: "vquelle_erf",
  statutes: "Grundk ngesamt_erf",
  segmentStatutes: `Segk ${SEGMENT_FIELDS.ngesamt}`,
  headings: "Grundk uebersex_net",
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

const entryEnvelope = (xml: string) => {
  if (/<!DOCTYPE\b/iu.test(xml)) {
    return { type: "invalid" } as const;
  }
  const parsed = Result.try(() => parseXmlDocument(xml));
  if (parsed.isErr()) {
    return { type: "invalid" } as const;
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
    return { type: "invalid" } as const;
  }
  if (root.childElementCount === 0 && !root.textContent?.trim()) {
    return root.localName === "root" || root.localName === "Segmente"
      ? ({ type: "empty" } as const)
      : ({ type: "invalid" } as const);
  }
  if (root.localName !== "Segmente") {
    return { type: "invalid" } as const;
  }
  if (
    root.getElementsByTagNameNS(root.namespaceURI, "Grundk").length === 0 &&
    root.getElementsByTagNameNS(root.namespaceURI, "Segk").length === 0
  ) {
    return { type: "invalid" } as const;
  }
  return { type: "present" } as const;
};

const literal = (text: string) => ({ text });
const missing = { type: "missing" } as const;

const collected = <Value>(values: Value[]) =>
  values.length === 0 ? missing : ({ type: "present", values } as const);

const fiscalProjection = <Origin extends "decision" | "headnote">(
  $: cheerio.CheerioAPI,
  origin: Origin,
) => {
  const occurrences = <Value>(
    elements: Element[],
    project: (text: string) => Value,
  ) =>
    elements.map((element) => {
      const text = $(element).text();
      return normalizedText(text) === ""
        ? ({ type: "blank" } as const)
        : ({ type: "present", ...project(text) } as const);
    });
  const read = <Value>(
    elements: Element[],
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
  const references = $("Grundk")
    .toArray()
    .flatMap((element) => {
      const group = $(element);
      const entries = occurrences(
        group.find(FISCAL_FIELDS.references).toArray(),
        unresolvedReference,
      );
      const labels = occurrences(
        group.find(FISCAL_FIELDS.referenceSources).toArray(),
        literal,
      );
      return Array.from(
        { length: Math.max(entries.length, labels.length) },
        (_, index) => ({
          reference: entries.at(index) ?? missing,
          source: labels.at(index) ?? missing,
        }),
      );
    });
  const segments = $("Segk")
    .toArray()
    .map((element) => {
      const field = (selector: string) =>
        read($(element).find(selector).toArray(), literal);
      return {
        statutes: read(
          $(element).find(SEGMENT_FIELDS.ngesamt).toArray(),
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
        segbez: field(SEGMENT_FIELDS.segbez),
        segnr2: field(SEGMENT_FIELDS.segnr2),
        stammnr: field(SEGMENT_FIELDS.stammnr),
        uebersex_net: field(SEGMENT_FIELDS.uebersex_net),
      };
    });
  return {
    keywords: distinctTexts(
      $,
      `${FISCAL_FIELDS.subjects}, ${FISCAL_FIELDS.terms}`,
    ),
    subjectCodes: distinctTexts($, FISCAL_FIELDS.subjectCodes),
    references: distinctTexts($, `Grundk ${FISCAL_FIELDS.references}`),
    statutes: distinctTexts(
      $,
      `${FISCAL_FIELDS.statutes}, ${FISCAL_FIELDS.segmentStatutes}`,
    ),
    fiscalFields: {
      type: "present" as const,
      origin,
      envelope: {
        appdat: read($(ENVELOPE_FIELDS.appdat).toArray(), literal),
        appdatbis: read($(ENVELOPE_FIELDS.appdatbis).toArray(), literal),
        av_veroeffentlicht: read(
          $(ENVELOPE_FIELDS.av_veroeffentlicht).toArray(),
          literal,
        ),
        behoerde: read($(ENVELOPE_FIELDS.behoerde).toArray(), literal),
        betreff: read($(ENVELOPE_FIELDS.betreff).toArray(), literal),
        doktyptxt: read($(ENVELOPE_FIELDS.doktyptxt).toArray(), literal),
        ecli: read($(ENVELOPE_FIELDS.ecli).toArray(), literal),
        erstfass: read($(ENVELOPE_FIELDS.erstfass).toArray(), literal),
        fsgnr: read($(ENVELOPE_FIELDS.fsgnr).toArray(), literal),
        gid: read($(ENVELOPE_FIELDS.gid).toArray(), literal),
        gz: read($(ENVELOPE_FIELDS.gz).toArray(), literal),
        lastchangedat: read(
          $(ENVELOPE_FIELDS.lastchangedat).toArray(),
          literal,
        ),
        stammnr: read($(ENVELOPE_FIELDS.stammnr).toArray(), literal),
        vadat: read($(ENVELOPE_FIELDS.vadat).toArray(), literal),
      },
      subjects: read($(FISCAL_FIELDS.subjects).toArray(), literal),
      terms: read($(FISCAL_FIELDS.terms).toArray(), literal),
      subjectCodes: read($(FISCAL_FIELDS.subjectCodes).toArray(), literal),
      references: collected(references),
      statutes: read($(FISCAL_FIELDS.statutes).toArray(), unresolvedReference),
      headings: read($(FISCAL_FIELDS.headings).toArray(), literal),
      segments: collected(segments),
    },
  };
};

// A fiscal envelope can still be readable when there is no decision XHTML.
export const parseFindokFiscalEntry = (
  xml: string,
  origin: "headnote" | "decision",
) => {
  const entry = entryEnvelope(xml);
  return entry.type === "present"
    ? fiscalProjection(load(xml, { xml: true }), origin).fiscalFields
    : entry;
};

const headingLevel = (element: Element): 1 | 2 | 3 => {
  const raw = parseIntegerToken(element.tagName.slice(1)).unwrapOr(3);
  if (raw <= 1) {
    return 1;
  }
  return raw === 2 ? 2 : 3;
};

/**
 * Every element name the document envelope states, in either entry.
 *
 * A `…_sub` element is the schema's wrapper around a repeated value, so its
 * children are the fields and the wrapper is not one: what the inventory has
 * to account for is `ngesamt`, not the container it repeats inside.
 */
export const listFindokDocumentFields = (xml: string): readonly string[] => {
  const $ = load(xml, { xml: true });
  const names = new Set<string>();
  for (const group of ["Grundk", "Segk"]) {
    $(group)
      .children()
      .each((_, element) => {
        if (!isTag(element)) {
          return;
        }
        if (element.tagName.endsWith("_sub")) {
          $(element)
            .children()
            .each((__, child) => {
              if (isTag(child)) {
                names.add(`${group}/${child.tagName}`);
              }
            });
          return;
        }
        names.add(`${group}/${element.tagName}`);
      });
  }
  return [...names];
};

const envelopeFields = ($: cheerio.CheerioAPI): FindokEnvelopeFields => ({
  headings: distinctTexts($, FISCAL_FIELDS.headings),
  lastChangedAt: optionalText($, ENVELOPE_FIELDS.lastchangedat),
  officiallyPublished: optionalText($, ENVELOPE_FIELDS.av_veroeffentlicht),
  originalCaseNumber: optionalText($, ENVELOPE_FIELDS.erstfass),
  publishedAt: optionalText($, ENVELOPE_FIELDS.vadat),
  validUntil: optionalText($, ENVELOPE_FIELDS.appdatbis),
  versionNumber: optionalText($, ENVELOPE_FIELDS.fsgnr),
  globalId: optionalText($, ENVELOPE_FIELDS.gid),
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
  const $ = load(xml, { xml: true });
  const sentences = $("Segk > txtascii")
    .toArray()
    .map((element) => normalizedText($(element).text()))
    .filter((text) => text !== "");
  return {
    envelope: envelopeFields($),
    headnoteNumbers: distinctTexts($, "Segk > rsnr"),
    legalSentence: sentences.length === 0 ? undefined : sentences.join("\n\n"),
    ...fiscalProjection($, "headnote"),
  };
};

export const parseFindokDecisionXml = (
  input: ParseFindokDecisionInput,
): Result<ParseFindokDecisionOutput, ParseXmlError> => {
  const entry = entryEnvelope(input.xml);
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
  const envelope = load(input.xml, { xml: true });
  const xhtmlSegments = envelope("Segk > txt")
    .toArray()
    .map((element) => envelope(element).text())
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
  const ecli = optionalText(envelope, ENVELOPE_FIELDS.ecli);
  const fiscal = fiscalProjection(envelope, "decision");
  const betreff = optionalText(envelope, ENVELOPE_FIELDS.betreff);
  return Result.ok({
    betreff,
    envelope: envelopeFields(envelope),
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
        ecli: ecli ?? null,
        court: input.court,
        decisionDate: input.decisionDate,
        decisionType: input.decisionType,
        keywords: fiscal.keywords,
        statutes: fiscal.statutes,
      },
      blocks,
    },
    ecli,
    fulltext: blocks.map((block) => block.plainText).join("\n\n"),
    textFidelity,
  });
};
