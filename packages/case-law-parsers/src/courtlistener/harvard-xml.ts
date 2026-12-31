// parser-output-unchanged: explicit script policies preserve the existing treatment of both HTML tags.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
// parser-output-unchanged: validation reads the source paragraphs directly, as the markup built from them parsed to.
/**
 * Harvard case XML as CourtListener serves it in `xml_harvard`, and inside
 * `html_with_citations` where that column holds the same XML: one
 * `<opinion>` root, author and judges lines, paragraphs, block quotations,
 * footnotes and printed page markers.
 *
 * Cheerio's XML mode repairs what it cannot read, so well-formedness is
 * checked first with slimdom. No DTD or entity declaration is accepted:
 * nothing is expanded and nothing external is resolved.
 */

import { Result } from "better-result";
import * as slimdom from "slimdom";

import type { OpinionType } from "@stll/case-law-parsers/courtlistener/vocabulary";
import { validationParagraphs } from "@stll/case-law-parsers/validate-ast";
import { type Element, isTag } from "@stll/html/nodes";

import {
  type BodyVocabulary,
  cdataAsText,
  conservesText,
  courtListenerNodeText,
  createUnitBuilder,
  graphicsIn,
  type PageAnchor,
  sourceTextOf,
  walkBody,
} from "./blocks";
import { loadXml, rootOf, spendDomNodes } from "./column-tree";
import { unitClass } from "./opinion-class";
import {
  blockAllowance,
  type FormatParse,
  TEXT_CANDIDATE_UNUSABLE,
  type TextBudget,
} from "./outcome";
import { WalkRanges } from "./walk-ranges";

export type FormatInput = {
  readonly text: string;
  /** Prefix of every block and note ID, unique to the opinion row. */
  readonly prefix: string;
  readonly rowType: OpinionType;
  readonly budget: TextBudget;
};

const XML_DECLARATION = /^\uFEFF?\s*<\?xml\s[^?]*\?>/u;
const DOCUMENT_TYPE = /<!(?:DOCTYPE|ENTITY)/iu;

/** The text after a leading XML declaration, the only one a fragment may carry. */
export const withoutXmlDeclaration = (text: string): string =>
  text.replace(XML_DECLARATION, "");

const classesOf = (element: Element): readonly string[] =>
  (element.attribs["class"] ?? "").split(/\s+/u);

const hasClass = (element: Element, name: string): boolean =>
  classesOf(element).includes(name);

const attribute = (element: Element, name: string): string | undefined => {
  const value = element.attribs[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
};

/** The attribute a page marker states its page in, or `null` for no marker. */
const pageLabelAttribute = (element: Element): string | null => {
  const name = element.name.toLowerCase();
  if (name === "page-number") {
    return "label";
  }
  if (name === "span" && hasClass(element, "star-pagination")) {
    return "label";
  }
  return name === "a" && hasClass(element, "page-label") ? "data-label" : null;
};

const pageAnchor = (element: Element): PageAnchor | undefined => {
  const labelAttribute = pageLabelAttribute(element);
  if (labelAttribute === null) {
    return undefined;
  }
  return {
    type: "page-anchor",
    label:
      attribute(element, labelAttribute) ??
      courtListenerNodeText(element).replace(/\s+/gu, ""),
  };
};

const isNoteBacklink = (element: Element): boolean =>
  element.name.toLowerCase() === "a" && hasClass(element, "footnote");

const HARVARD_VOCABULARY: Omit<BodyVocabulary, "backlink"> = {
  paragraphs: {
    p: "body",
    disposition: "body",
    blockquote: "quote",
    judges: "panel",
    headnotes: "headnotes",
    syllabus: "syllabus",
    summary: "summary",
    attorneys: "counsel",
    parties: "parties",
    docketnumber: "front-matter",
    court: "front-matter",
    decisiondate: "front-matter",
    otherdate: "front-matter",
    citation: "front-matter",
    history: "history",
    seealso: "apparatus",
    correction: "apparatus",
  },
  headings: new Set(["author"]),
  containers: new Set(["casebody", "div"]),
  inlines: new Set([
    "a",
    "b",
    "bracketnum",
    "cite",
    "em",
    "extracted-citation",
    "footnotemark",
    "i",
    "page-number",
    "small",
    "span",
    "strong",
    "sub",
    "sup",
    "u",
  ]),
  opinion: (element) =>
    element.name.toLowerCase() === "opinion"
      ? { domType: attribute(element, "type") ?? null }
      : null,
  footnote: (element) => {
    const name = element.name.toLowerCase();
    if (name === "footnote") {
      return { label: attribute(element, "label") ?? "" };
    }
    if (name !== "div" || !hasClass(element, "footnote")) {
      return null;
    }
    const backlink = element.children.find(
      (child): child is Element => isTag(child) && isNoteBacklink(child),
    );
    return {
      label:
        attribute(element, "label") ??
        (backlink === undefined
          ? ""
          : courtListenerNodeText(backlink).replace(/\s+/gu, " ").trim()),
    };
  },
  pageAnchor,
  noteCall: (element) => {
    const name = element.name.toLowerCase();
    if (name === "footnotemark") {
      return { kind: "mark", mark: courtListenerNodeText(element) };
    }
    const href = name === "a" ? attribute(element, "href") : undefined;
    return href !== undefined &&
      href.length > 1 &&
      href.startsWith("#") &&
      hasClass(element, "footnote")
      ? { kind: "target", id: href.slice(1) }
      : null;
  },
};

/**
 * Whether `body` is a well-formed XML fragment of elements, read inside a
 * synthetic wrapper so a fragment without one root is still checked.
 */
const isWellFormedFragment = (body: string): boolean => {
  const parsed = Result.try(() =>
    slimdom.parseXmlDocument(`<cl-fragment>${body}</cl-fragment>`),
  );
  if (Result.isError(parsed)) {
    return false;
  }
  const root = parsed.value.documentElement;
  if (root === null) {
    return false;
  }
  return Array.from(root.childNodes).every(
    (node) =>
      node.nodeType !== slimdom.Node.TEXT_NODE ||
      (node.nodeValue ?? "").trim() === "",
  );
};

export const parseHarvardXml = ({
  budget,
  prefix,
  rowType,
  text,
}: FormatInput): FormatParse => {
  const body = withoutXmlDeclaration(text);
  if (body.trim() === "") {
    return { status: "unusable", reason: TEXT_CANDIDATE_UNUSABLE.BLANK };
  }
  if (DOCUMENT_TYPE.test(body)) {
    return { status: "unusable", reason: TEXT_CANDIDATE_UNUSABLE.DECLARED_DTD };
  }
  // Cheerio's parser does not recurse, so the tree is measured before the
  // well-formedness check or any walk can recurse through it.
  const tree = loadXml(budget, body);
  if (tree.status === "over-limit") {
    return tree;
  }
  const { $ } = tree;
  const root = rootOf($);
  const refused = spendDomNodes(budget, root);
  if (refused !== null) {
    return refused;
  }
  if (!isWellFormedFragment(body)) {
    return {
      status: "unusable",
      reason: TEXT_CANDIDATE_UNUSABLE.MALFORMED_XML,
    };
  }
  if ($("opinion").length === 0) {
    return {
      status: "unusable",
      reason: TEXT_CANDIDATE_UNUSABLE.MISSING_OPINION,
    };
  }
  const graphics = graphicsIn(root);
  if (Object.keys(graphics).length > 0) {
    return { status: "requires-assets", graphics };
  }
  cdataAsText(root);

  const ranges = budget.recordRanges
    ? new WalkRanges(body, body, text.length - body.length)
    : undefined;
  const builder = createUnitBuilder({
    ranges,
    rootOpinionPolicy: "multiple",
    prefix,
    bodyRole: (domType, position) => unitClass(rowType, domType, position).body,
    blockAllowance: blockAllowance(budget),
    boundaries: "markup",
  });
  const calls = new Map<string, Element | null>();
  const cache = new WeakMap<Element, { label: string }>();
  const vocabulary: BodyVocabulary = {
    ...HARVARD_VOCABULARY,
    footnote: (element) => {
      const note = cache.get(element) ?? HARVARD_VOCABULARY.footnote(element);
      if (note) {
        cache.set(element, note);
      }
      return note;
    },
    recordCall: (call, note) => {
      const id = attribute(call, "id");
      if (id) {
        calls.set(id, calls.has(id) ? null : note);
      }
    },
    backlink: (element) => {
      const href = attribute(element, "href");
      const note = element.parent;
      return (
        !!note &&
        isTag(note) &&
        isNoteBacklink(element) &&
        !!href?.startsWith("#") &&
        calls.get(href.slice(1)) === note &&
        courtListenerNodeText(element).trim() ===
          vocabulary.footnote(note)?.label
      );
    },
  };
  const { noteCalls, unknownConstructs } = walkBody({
    scripts: {
      sup: "unwrap-output-unchanged",
      sub: "unwrap-output-unchanged",
    },
    $,
    root,
    vocabulary,
    builder,
  });
  const { notes, overLimit, pageAnchors, units } = builder.finish();
  if (overLimit) {
    return { status: "over-limit", limit: "BLOCKS" };
  }
  if (units.length === 0) {
    return {
      status: "unusable",
      reason: TEXT_CANDIDATE_UNUSABLE.NO_VISIBLE_TEXT,
    };
  }
  // The source text is read by its own walk over the XML tree, with XML's
  // semantics: CDATA is text, and nothing is reparsed as HTML.
  const source = sourceTextOf(root, vocabulary);
  if (!conservesText(source.paragraphs.join(" "), units)) {
    return {
      status: "unusable",
      reason: TEXT_CANDIDATE_UNUSABLE.TEXT_NOT_CONSERVED,
    };
  }
  return {
    status: "parsed",
    text: {
      ...(ranges ? { ranges } : {}),
      units,
      counts: {
        noteSpanDefects: 0,
        pageAnchors,
        notes,
        publisherLinks:
          $("a[href]").not(".footnote, .page-label").length +
          $("extracted-citation").length,
        paginationCharacters: source.paginationCharacters,
        backlinkCharacters: source.backlinkCharacters,
        unknownConstructs,
        noteCalls,
      },
      printed: source.printed,
      validationParagraphs: validationParagraphs(source.paragraphs),
    },
  };
};
