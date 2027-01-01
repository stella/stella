// parser-output-unchanged: explicit script policies preserve the existing treatment of both HTML tags.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: lists are appended one element at a time and the least index and longest reach read in loops (from Infinity and -Infinity) instead of spread call arguments; same values.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: replacing static Record lookup tables with Map preserves identical parser output.
// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
// parser-output-unchanged: the lost-content verdict is the same validateAst result; only the logging moved to the pipeline.
// parser-output-unchanged: Whole-document validation reuses the unmodified parsed source; bounded decision subtrees retain serialization and reparsing, so diagnostics and output are unchanged.
/**
 * Court of Justice of the European Union (CJEU) XHTML parser.
 *
 * Converts the Cellar XHTML manifestation of a judgment, order or
 * Advocate General opinion into a canonical DocumentAst.
 *
 * The Cellar XHTML is produced by the Publications Office's
 * `fmx2xhtml` converter and is annotated with a stable `coj-*` class
 * vocabulary that is identical in all 24 official languages. Every
 * decision made here keys off those classes and off the document's
 * own `id="pointN"` paragraph anchors, never off wording, so the same
 * parser handles Bulgarian, Greek and Irish without a language table.
 *
 * The same markup is served both on its own and embedded in a portal
 * page that surrounds it with navigation, contact and footer blocks, so
 * the parse is bounded to the subtree the converter's vocabulary lives
 * in before anything else happens — see `ecjDocumentRoot`.
 *
 * Structure:
 *   p.coj-sum-title-1      leading run: court + date (decision title)
 *                          later:       top-level section headings
 *   p.coj-index            parenthesised keyword chain
 *   p.coj-normal etc.      header block (parties, coram, procedure)
 *   p.coj-title-grseq-N    sub-headings, N = depth
 *   table                  one row: [marker cell | content cell]
 *                          marker p.coj-count#pointN = paragraph number
 *                          marker without an id      = quote/list bullet
 *   hr.coj-note            separator before the footnote list
 *
 * Advocate General opinions carry no dedicated heading class. Their
 * body headings are `p.coj-normal` paragraphs set entirely in bold or
 * italic, with the section marker in its own span; the marker's shape
 * gives the depth.
 *
 * Completeness outranks fidelity throughout. Every classification here
 * is a promotion — a paragraph that is not recognised as a heading is
 * still emitted as a paragraph, and an element the vocabulary does not
 * cover still contributes its text. A decision rendered with the wrong
 * shape is a bad reading experience; a decision missing a paragraph is
 * a wrong answer, and the reader cannot tell that it happened.
 */

import { Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  noteCallHref,
  resolveNoteCallLinks,
} from "@stll/case-law-parsers/note-call-links";
import { sanitizeUrl } from "@stll/case-law-parsers/sanitize-url";
import {
  ANONYMIZED_CLASS,
  appendTextInline,
  inlinesToPlainText,
  ownTableRows,
  visibleHtmlText,
  walkInlines,
  type WalkInlinesOptions,
} from "@stll/case-law-parsers/shared-inlines";
import { validateAst } from "@stll/case-law-parsers/validate-ast";
import { pushEach } from "@stll/collections";
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import { type AnyNode, type Element, isTag, isText } from "@stll/html/nodes";
// parser-output-unchanged: imports the document AST from its package owner
import type {
  Block,
  DocumentAst,
  HeadingBlock,
  Inline,
  ParagraphBlock,
  ParagraphRole,
} from "@stll/legal-ast/document-ast";
import { hasInlineChildren } from "@stll/legal-ast/document-ast";
import {
  normalizeInlineLine,
  stripInlineLinePrefix,
} from "@stll/legal-ast/inline-line";

// ── Public API ─────────────────────────────────────────────

export type ParseEcjDecisionInput = {
  caseNumber: string;
  ecli: string | undefined;
  court: string;
  decisionDate: string | undefined;
  decisionType: string | undefined;
  /** Human-facing EUR-Lex URL for the decision. */
  sourceUrl: string | undefined;
  /**
   * Language of this variant. A CJEU case number identifies up to 24
   * documents, so a diagnostic log without it cannot be acted on.
   */
  language?: string | undefined;
  /** CELEX number, used as the AST document id. */
  celex: string;
  /** Cellar XHTML manifestation. */
  html: string;
  /**
   * The same manifestation as `loadEcjDocument` loaded it for a check made
   * before the parse, so the parse does not load it again. Used only when it
   * holds exactly the markup the parse would load.
   */
  loaded?: EcjLoadedDocument | undefined;
};

/** A manifestation loaded once, for a caller that reads it before the parse. */
export type EcjLoadedDocument = {
  readonly source: string;
  readonly $: ReturnType<typeof load>;
};

export type ParseEcjDecisionOutput = {
  documentAst: DocumentAst;
  fulltext: string;
  /** Keyword chain from the `coj-index` line, one entry per segment. */
  keywords: string[];
  /**
   * The chain sets a hyphen-like character between spaces that is not its
   * one separator, so it was kept whole there rather than split on a guess.
   * The adapter counts it.
   */
  keywordChainKeptWhole: boolean;
  /**
   * What the suspended-compound rule decided, where a segment after a spaced
   * hyphen-like character opens with a listed joining word; null where none
   * does. The rule reads a typographic ambiguity, so every case it decides is
   * counted by the adapter.
   */
  keywordJoiningDecision: KeywordJoiningDecision | null;
  /**
   * What bounded the parse. A caller storing the result needs it:
   * `document` says the response carried none of the converter's
   * vocabulary, so whatever the walk emitted came from a page rather
   * than from the Court's own output.
   */
  boundary: EcjDocumentBoundary;
  /**
   * Codes of the issues `validateAst` found, empty on a clean parse. The
   * adapter falls back to the stripped text on lost content, and tests
   * assert on retention without re-walking the source document.
   */
  validationIssues: string[];
};

/**
 * The slot above the title of the Court's own HTML, filled where it is
 * empty with the word `null`: the template prints an unset label as the
 * string instead of leaving the paragraph out. Other languages print the
 * provisional-edition banner there ("DOCUMENT DE TRAVAIL", "Preliminär
 * utgåva"), so the slot is only removed when it holds nothing but that
 * word and comes before any other text of the body.
 */
const UNSET_LEADING_LABEL =
  /(<body\b[^>]*>(?:\s|<!--[\s\S]*?-->)*)<p\b[^>]*>\s*null\s*<\/p>/iu;

const withoutUnsetLeadingLabel = (html: string): string =>
  html.replace(UNSET_LEADING_LABEL, "$1");

/**
 * Load a manifestation as it is, for a check that must come before its parse.
 * The parse reuses the load unless it removes an unset leading label first.
 */
export const loadEcjDocument = (html: string): EcjLoadedDocument => ({
  source: html,
  $: load(html),
});

export const parseEcjDecisionHtml = (
  input: ParseEcjDecisionInput,
): ParseEcjDecisionOutput => {
  const html = withoutUnsetLeadingLabel(input.html);
  const $ = input.loaded?.source === html ? input.loaded.$ : load(html);
  const { boundary, root: $document } = ecjDocumentRoot($);
  const blocks = buildBlocks($, $document);
  resolveNoteCallLinks(blocks);
  const {
    keywords,
    keptWhole: keywordChainKeptWhole,
    joining: keywordJoiningDecision,
  } = extractKeywords($document);

  const validationHtml = documentSource($, $document, html);
  // Measured, not logged: the adapter uses the verdict to fall back to the
  // stripped text, and the pipeline reports retention for what is stored.
  const validation = validateAst(
    validationHtml,
    blocks,
    tagNameOf($document.get(0)) === "body" ? { document: $ } : undefined,
  );

  return {
    documentAst: {
      version: 1,
      source: {
        system: "cellar.publications.europa.eu",
        documentId: input.celex,
        webUrl: input.sourceUrl ?? "",
        printUrl: "",
      },
      metadata: {
        caseNumber: input.caseNumber,
        ecli: input.ecli ?? null,
        court: input.court,
        decisionDate: input.decisionDate ?? null,
        decisionType: input.decisionType ?? null,
        keywords,
        statutes: [],
      },
      blocks,
    },
    fulltext: toFulltext(blocks),
    keywords,
    keywordChainKeptWhole,
    keywordJoiningDecision,
    boundary,
    validationIssues: validation.issues.map((issue) => issue.code),
  };
};

/**
 * Render the AST back to plain text. Paragraph numbers are re-attached
 * here because search, citation extraction and the AI pipeline all read
 * `fulltext` and CJEU case law is cited by paragraph number.
 */
const toFulltext = (blocks: readonly Block[]): string => {
  const lines: string[] = [];
  for (const block of blocks) {
    const text = block.plainText.trim();
    if (!text) {
      continue;
    }
    const number =
      block.type === "paragraph" && block.number !== undefined
        ? `${block.number} `
        : "";
    lines.push(`${number}${text}`);
  }
  return lines.join("\n\n");
};

// ── Class vocabulary ───────────────────────────────────────

/**
 * Class vocabulary, written unprefixed.
 *
 * The Publications Office renamed these classes when its converter
 * moved to version 9: documents generated before that carry `normal`,
 * `count`, `sum-title-1`, and documents generated after carry
 * `coj-normal`, `coj-count`, `coj-sum-title-1`. Nothing else about the
 * markup changed, and both forms are served today — the prefix follows
 * when the document was converted, not when it was decided. Class
 * lookups here strip the prefix so one vocabulary covers both.
 */
const CLASS = {
  bold: "bold",
  italic: "italic",
  /** Ordinary body paragraph, inside a row cell or standing alone. */
  normal: "normal",
  /** Decision title lines and top-level section headings. */
  title: "sum-title-1",
  /** Parenthesised keyword chain under the title. */
  index: "index",
  /** Marker cell of a two-column row (paragraph number, bullet, quote). */
  count: "count",
  /** Footnote separator and footnote bodies. */
  note: "note",
} as const;

const CLASS_PREFIX = "coj-";

/** Selector matching a class in either converter's spelling. */
const sel = (name: string): string => `.${CLASS_PREFIX}${name}, .${name}`;

/** The keyword line of the Court's own HTML and of its GENDOC XHTML. */
const COURT_KEYWORD_CLASS = "C71Indicateur";

const NO_BREAK_SPACE = String.fromCodePoint(0xa0);

/** Sub-heading depth, e.g. `coj-title-grseq-2`. */
const GRSEQ_CLASS = /^title-grseq-(?<depth>\d+)$/u;
/** Signature block wrappers: `signaturecase`, `signatory3left`, … */
const SIGNATURE_CLASS_PREFIX = "signat";
/** Publisher paragraph anchor, e.g. `id="point42"`. */
const POINT_ID = /^point(?<number>\d+)$/u;

// ── Document boundary ──────────────────────────────────────

/**
 * Classes that only ever sit on converter output. Every decision the
 * Court publishes carries several of them: a title line, a keyword
 * chain, a marker cell, a body paragraph.
 */
const DOCUMENT_MARKER_CLASSES = [
  CLASS.title,
  CLASS.index,
  CLASS.count,
  CLASS.normal,
] as const;

const classSelector = (prefix: string): string =>
  DOCUMENT_MARKER_CLASSES.map((name) => `.${prefix}${name}`).join(", ");

/** The oldest layout's wrapper, the only structure it annotates. */
const LEGACY_DOCUMENT_CONTAINER = "div.texte";

/**
 * Whether an XHTML item is the simplified rendition, which its converter
 * labels in the content type it declares. Such an item can leave out the
 * title and closing matter its source HTML prints.
 */
export const ecjIsSimplifiedHtml = (html: string): boolean =>
  html.includes("html-simplified;") &&
  (
    load(html)('head > meta[http-equiv="content-type" i]').attr("content") ?? ""
  ).startsWith("html-simplified;");

/**
 * Selectors that mark converter output, most specific first.
 *
 * A document is converted once and so carries one spelling throughout,
 * which is why these are tried in order rather than unioned: the
 * prefixed vocabulary belongs to the converter alone and cannot be
 * confused with a hosting page's own markup, so it decides the boundary
 * whenever it is present. The last entry covers the oldest layout,
 * which puts no classes on its paragraphs at all and instead wraps the
 * whole decision in one container.
 */
const DOCUMENT_MARKER_SELECTORS = [
  classSelector(CLASS_PREFIX),
  classSelector(""),
  LEGACY_DOCUMENT_CONTAINER,
] as const;

/** Ancestor chain of a node, outermost first, the node itself last. */
const ancestorChain = (node: AnyNode): AnyNode[] => {
  const chain: AnyNode[] = [];
  for (let current: AnyNode | null = node; current; current = current.parent) {
    chain.unshift(current);
  }
  return chain;
};

/** Deepest element that contains every one of `nodes`. */
const commonAncestor = (nodes: readonly Element[]): Element | undefined => {
  let chain = nodes[0] === undefined ? [] : ancestorChain(nodes[0]);
  for (const node of nodes.slice(1)) {
    const other = ancestorChain(node);
    let depth = 0;
    while (
      depth < chain.length &&
      depth < other.length &&
      chain[depth] === other[depth]
    ) {
      depth += 1;
    }
    chain = chain.slice(0, depth);
  }
  const deepest = chain.at(-1);
  // The chain bottoms out at the document node, which is not an
  // element and cannot be walked as one.
  return deepest !== undefined && isTag(deepest) ? deepest : undefined;
};

/**
 * A parse boundary, and what the boundary was read off.
 *
 * `converter` bounds the decision by the source's own markers.
 * `document` is the fallback to `<body>`, which says the response held
 * no marker at all — a distinction the caller has to make, since it
 * separates a layout the parser does not recognise from a page that is
 * not converter output in the first place.
 */
export type EcjDocumentRoot =
  | { boundary: "converter"; root: cheerio.Cheerio<AnyNode> }
  | { boundary: "document"; root: cheerio.Cheerio<AnyNode> }
  | { boundary: "page-chrome"; root: cheerio.Cheerio<AnyNode> };

type EcjDocumentBoundary = EcjDocumentRoot["boundary"];

/**
 * Class prefix of the Europa Component Library, the design system every
 * europa.eu site is built from.
 *
 * It is the publisher's own annotation for its own furniture — header,
 * language selector, cookie banner, contact block, footer — and it is
 * spelled the same in all 24 languages, which a phrase list could never
 * be. A converter manifestation carries none of it: the converter emits
 * the document and nothing around it.
 */
const CHROME_CLASS_PREFIX = "ecl-";

/**
 * Whether the page is built out of the publisher's component library.
 *
 * Read off class tokens rather than off any text, and confirmed token by
 * token: an attribute substring match would also accept a class that
 * merely contains the prefix.
 */
export const ecjPageCarriesChrome = ($: cheerio.CheerioAPI): boolean =>
  $(`[class*="${CHROME_CLASS_PREFIX}"]`)
    .toArray()
    .some((element) =>
      ($(element).attr("class") ?? "")
        .split(/\s+/u)
        .some((token) => token.startsWith(CHROME_CLASS_PREFIX)),
    );

/**
 * The subtree holding the decision.
 *
 * A manifestation served on its own is the decision and nothing else,
 * so this is its `<body>`. The same markup is also published embedded
 * in a portal page, where the decision is one panel among navigation,
 * contact and footer blocks that are the site's, not the Court's. Those
 * blocks are not document text at all, so they are excluded by a
 * boundary rather than by recognising what they say: the decision is
 * the deepest element containing every one of the converter's own
 * marker elements, and page furniture is by construction outside it.
 *
 * Reading the boundary off the converter's vocabulary keeps this
 * working in all 24 languages, where a wording-based rule would hold in
 * one. Where no marker is found the whole body is the document, so an
 * unrecognised layout still contributes all of its text.
 *
 * A missing marker on its own says only that: unmatched. It becomes
 * `page-chrome` — a page served where a decision would be — when the
 * body is additionally built out of the publisher's component library,
 * which converter output never is. Both signals are the publisher's own
 * annotations, and a caller storing text needs the pair: one selector
 * that stopped matching must not turn a decision into a page.
 */
export const ecjDocumentRoot = ($: cheerio.CheerioAPI): EcjDocumentRoot => {
  const $body = $("body");
  for (const selector of DOCUMENT_MARKER_SELECTORS) {
    const marked = $body.find(selector).toArray();
    const ancestor = commonAncestor(marked);
    if (ancestor === undefined) {
      continue;
    }
    // The oldest layout annotates nothing but its own wrapper, so its
    // single marker is its own common ancestor and the decision is that
    // wrapper's container. Every other layout marks the paragraphs, and
    // a marked element that contains the rest is already the boundary:
    // promoting past it would step back out into the carrying page.
    const parent = ancestor.parent;
    if (
      selector === LEGACY_DOCUMENT_CONTAINER &&
      marked.length === 1 &&
      marked.at(0) === ancestor &&
      parent !== null &&
      isTag(parent)
    ) {
      return { boundary: "converter", root: $(parent) };
    }
    return { boundary: "converter", root: $(ancestor) };
  }
  return ecjPageCarriesChrome($)
    ? { boundary: "page-chrome", root: $body }
    : { boundary: "document", root: $body };
};

/**
 * Source text the AST is measured against: the decision, not the page
 * that carried it. Measuring against the page would read the furniture
 * the boundary excluded as lost content, and send a correct parse down
 * the caller's fallback path.
 *
 * Serializing is skipped when the decision is the whole body, which is
 * what a manifestation served on its own looks like.
 */
const documentSource = (
  $: cheerio.CheerioAPI,
  $document: cheerio.Cheerio<AnyNode>,
  html: string,
): string =>
  tagNameOf($document.get(0)) === "body" ? html : $.html($document);

/** The decision's markup, and what bounded it. */
export type EcjDocumentSource = {
  boundary: EcjDocumentBoundary;
  html: string;
};

/**
 * The converter that produced this manifestation, from the comment it leaves
 * above the document.
 *
 * It is what tells the `coj-`prefixed class vocabulary apart from the
 * unprefixed one the pre-version-9 pipeline emitted, so a row that carries it
 * states which of the two layouts its parse was of.
 */
const CONVERTER_COMMENT =
  /<!--\s*fmx2xhtml\s*#\s*converter_version:(?<version>[^\s#]+)/u;

export const ecjConverterVersion = (html: string): string | undefined =>
  CONVERTER_COMMENT.exec(html)?.groups?.["version"];

/**
 * The decision's own markup, lifted out of whatever page carried it.
 *
 * For callers that need the source text without a parse, so that a
 * fallback path keeps the same boundary a successful parse would have —
 * including the case where there was no marker to bound it by, which
 * the caller must be able to tell apart from a bounded document.
 */
export const ecjDocumentHtml = (input: string): EcjDocumentSource => {
  const html = withoutUnsetLeadingLabel(input);
  const $ = load(html);
  const document = ecjDocumentRoot($);
  return {
    boundary: document.boundary,
    html: documentSource($, document.root, html),
  };
};

/** Semantic heading tags, mapped onto the AST's three levels. */
const HEADING_TAGS = new Map<string, 1 | 2 | 3>(
  Object.entries({
    h1: 1,
    h2: 1,
    h3: 2,
    h4: 3,
    h5: 3,
    h6: 3,
  }),
);

const HEADING_LEVELS = [1, 2, 3] as const;
type HeadingLevel = (typeof HEADING_LEVELS)[number];

const toHeadingLevel = (depth: number): HeadingLevel =>
  HEADING_LEVELS.find((level) => level === depth) ?? 3;

const classDepth = (
  classNames: readonly string[],
  pattern: RegExp,
): number | undefined => {
  for (const name of classNames) {
    const depth = pattern.exec(name)?.groups?.["depth"];
    if (depth !== undefined) {
      const parsed = parseIntegerToken(depth);
      if (parsed.isOk()) {
        return parsed.value;
      }
    }
  }
  return undefined;
};

// ── Inline walking ─────────────────────────────────────────

/**
 * The Court's own HTML calls a note with `<a href="#Footnote*"
 * name="Footref*">` and names the note `<a name="Footnote*">`; the mark is
 * a number or one or more asterisks.
 */
const COURT_NOTE_CALL = /^#Footnote(?:\d+|\*+)$/u;

/**
 * A note of the Court's own HTML: the language note (`C40FootnoteLangue`,
 * `C42FootnoteLangue`, `C49FootnoteLangue`) and every other (`Cfootnotetext`).
 */
const COURT_FOOTNOTE_CLASS = /^C(?:\d{2})?footnote/iu;

/** Whether a fragment is a footnote call, in the converter's or the Court's HTML. */
const isNoteCallHref = (href: string): boolean =>
  href.startsWith("#t-") || COURT_NOTE_CALL.test(href);

/**
 * A footnote call (`<a id="c-…" href="#t-…">`) names its note by the
 * note's anchor, which is the note's `noteId`; it becomes a placeholder
 * that `resolveNoteCallLinks` points at the note's block. Every other
 * fragment (the note's link back to its call) is flattened to text, and
 * `sanitizeUrl` keeps external ECLI/OJ references (http/https).
 */
const ecjHref = (href: string): string | undefined =>
  isNoteCallHref(href) ? noteCallHref(href.slice(1)) : sanitizeUrl(href);

/**
 * Cellar XHTML carries emphasis on classed `<span>`s and uses `<a>` both
 * for external references and for its footnote calls (`ecjHref`).
 */
const ECJ_INLINE_OPTIONS = {
  sanitizeHref: ecjHref,
  scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
  superscriptClasses: ["super", `${CLASS_PREFIX}super`],
  emphasisClasses: {
    bold: [CLASS.bold, `${CLASS_PREFIX}${CLASS.bold}`],
    italic: [CLASS.italic, `${CLASS_PREFIX}${CLASS.italic}`],
  },
} satisfies WalkInlinesOptions;

const walkEcjInlines = (
  $: cheerio.CheerioAPI,
  el: cheerio.Cheerio<AnyNode>,
  options: WalkInlinesOptions = ECJ_INLINE_OPTIONS,
): Inline[] => collapseWhitespace(walkInlines($, el, options));

/**
 * The converter pretty-prints its output, so inline text arrives with
 * the source's indentation newlines and tabs inside it, and CJEU text
 * is dense with non-breaking spaces ("Article 267"). Collapse every
 * whitespace run to one plain space and trim the paragraph's outer
 * edges; explicit `<br/>` breaks survive as `line-break` inlines.
 *
 * The runs are read as one character sequence in document order, across
 * wrappers: a wrapper may own the only gap between two words, and a gap
 * already written before a wrapper (or a break, or the paragraph's start)
 * absorbs the wrapper's own leading space. So the paragraph's plain text
 * is its inlines joined, with no trim after the fact.
 */
const collapseWhitespace = (inlines: readonly Inline[]): Inline[] => {
  let atGap = true;
  const collapse = (nodes: readonly Inline[]): Inline[] =>
    nodes.flatMap((node): Inline[] => {
      if (node.type === "text") {
        const spaced = node.text.replace(/\s+/gu, " ");
        const text = atGap && spaced.startsWith(" ") ? spaced.slice(1) : spaced;
        if (text === "") {
          return [];
        }
        atGap = text.endsWith(" ");
        return [{ ...node, text }];
      }
      if (node.type === "line-break") {
        atGap = true;
        return [node];
      }
      if (!hasInlineChildren(node)) {
        return [node];
      }
      return [{ ...node, children: collapse(node.children) }];
    });
  return trimEdge(
    trimEdge(dropGapsBeforeBreaks(collapse(inlines)), "start"),
    "end",
  );
};

/**
 * Drop the gap a break follows, read backwards across wrappers, so a line
 * reads the same on both sides of a break: the gap after one is already
 * absorbed while collapsing.
 */
const dropGapsBeforeBreaks = (inlines: readonly Inline[]): Inline[] => {
  let beforeBreak = false;
  const walk = (nodes: readonly Inline[]): Inline[] =>
    nodes
      .toReversed()
      .flatMap((node): Inline[] => {
        if (node.type === "text") {
          const text = beforeBreak ? node.text.trimEnd() : node.text;
          if (text === "") {
            return [];
          }
          beforeBreak = false;
          return [{ ...node, text }];
        }
        if (node.type === "line-break") {
          beforeBreak = true;
          return [node];
        }
        if (!hasInlineChildren(node)) {
          return [node];
        }
        return [{ ...node, children: walk(node.children) }];
      })
      .toReversed();
  return walk(inlines);
};

/**
 * Drop the gaps and breaks at one edge of an inline list, descending into
 * wrappers and past inlines that render nothing (page anchors, emptied
 * wrappers), until the first visible character.
 */
const trimEdge = (
  inlines: readonly Inline[],
  edge: "start" | "end",
): Inline[] => {
  const nodes = edge === "start" ? inlines : inlines.toReversed();
  const kept: Inline[] = [];
  let trimming = true;
  for (const node of nodes) {
    if (!trimming) {
      kept.push(node);
      continue;
    }
    if (node.type === "line-break") {
      continue;
    }
    if (node.type === "text") {
      const text =
        edge === "start" ? node.text.trimStart() : node.text.trimEnd();
      if (text !== "") {
        kept.push({ ...node, text });
        trimming = false;
      }
      continue;
    }
    if (!hasInlineChildren(node)) {
      kept.push(node);
      continue;
    }
    const children = trimEdge(node.children, edge);
    kept.push({ ...node, children });
    trimming = inlinesToPlainText(children) === "";
  }
  return edge === "start" ? kept : kept.toReversed();
};

const textOf = (el: cheerio.Cheerio<AnyNode>): string =>
  visibleHtmlText(el).replace(/\s+/gu, " ").trim();

// ── Keywords ───────────────────────────────────────────────

/**
 * Chain delimiters are language-specific: parentheses in English and
 * French, guillemets in Greek, low/high quotes in German and Bulgarian
 * (`„…“`, whose closer is an *initial* quote in Unicode). Strip the
 * bracket and quote classes from both ends rather than enumerating
 * pairs or trusting their directionality. Exactly one character at
 * each end: a keyword can itself end in a bracket ("Article 7(1)(e)(ii)
 * of Regulation No 40/94") and only the outermost one is the chain's.
 */
const CHAIN_DELIMITERS =
  /^[\p{Ps}\p{Pe}\p{Pi}\p{Pf}]|[\p{Ps}\p{Pe}\p{Pi}\p{Pf}]$/gu;

/**
 * The dashes a chain separates keywords with: en dash and em dash. They never
 * stand between spaces inside a keyword except to close a range (below).
 */
const KEYWORD_DASH = "[\\u2013\\u2014]";

/**
 * Hyphen-like characters a translation may also set between keywords:
 * hyphen, non-breaking hyphen, figure dash, horizontal bar. The Romanian
 * chain of T-691/14 separates its keywords with a no-break space, a
 * non-breaking hyphen and a space. Between spaces they are ambiguous: a
 * Finnish suspended compound (`Privacy Shield ‑ ja Safe Harbour ‑järjestely`)
 * sets one inside a keyword. The ASCII hyphen-minus is never a separator.
 */
const AMBIGUOUS_KEYWORD_DASH = "[\\u2010\\u2011\\u2012\\u2015]";

/** Every hyphen-like character between whitespace, with its spacing. */
const SPACED_AMBIGUOUS_DASH = new RegExp(
  `\\s${AMBIGUOUS_KEYWORD_DASH}\\s`,
  "gu",
);

/**
 * The words for "and" and "or" in the Court's languages: what joins the
 * halves of a suspended compound (`Privacy Shield ‑ ja Safe Harbour
 * ‑järjestely`). The one list of them; nothing else names these words.
 *
 * `a`, `e`, `in` and `et` also open Latin terms the Court prints in lower
 * case (`a fortiori`, `e contrario`, `in dubio pro reo`, `et al.`). The word
 * alone therefore never decides: see {@link SUSPENDED_HALF}.
 */
export const KEYWORD_JOINING_WORDS: ReadonlyMap<string, readonly string[]> =
  new Map([
    ["bg", ["и", "или"]],
    ["cs", ["a", "i", "nebo", "či"]],
    ["da", ["og", "eller"]],
    ["de", ["und", "oder"]],
    ["el", ["και", "ή"]],
    ["en", ["and", "or"]],
    ["es", ["y", "e", "o", "u"]],
    ["et", ["ja", "ning", "või"]],
    ["fi", ["ja", "sekä", "tai"]],
    ["fr", ["et", "ou"]],
    ["ga", ["agus", "nó"]],
    ["hr", ["i", "ili"]],
    ["hu", ["és", "vagy"]],
    ["it", ["e", "ed", "o", "od"]],
    ["lt", ["ir", "ar", "arba"]],
    ["lv", ["un", "vai"]],
    ["mt", ["u", "jew"]],
    ["nl", ["en", "of"]],
    ["pl", ["i", "oraz", "lub", "albo"]],
    ["pt", ["e", "ou"]],
    ["ro", ["și", "sau"]],
    ["sk", ["a", "i", "alebo"]],
    ["sl", ["in", "ali"]],
    ["sv", ["och", "eller"]],
  ]);

const JOINING_WORD = new RegExp(
  `^(?:${[...new Set([...KEYWORD_JOINING_WORDS.values()].flat())].join("|")})\\s`,
  "u",
);

/**
 * The first half of a suspended compound left open: a hyphen-like character
 * after a space and directly before a letter, as in `Harbour ‑järjestely`.
 * A Latin term never carries one, so a joining word followed by it is a
 * compound and a joining word without it is the start of a keyword.
 */
const SUSPENDED_HALF = new RegExp(`\\s${AMBIGUOUS_KEYWORD_DASH}\\p{L}`, "u");

/** A hyphen-like character between spaces, an ordinary one before it. */
const SPACED_AMBIGUOUS_DASH_AFTER_SPACE = new RegExp(
  `[^\\S\\u00a0]${AMBIGUOUS_KEYWORD_DASH}\\s`,
  "u",
);

/**
 * Keyword separator: a non-breaking space, a keyword dash, then an
 * ordinary space. The trailing space must not be non-breaking — that
 * form ("Regula (ES) 2016/679 – 2. panta 2. punkts" in Latvian) is a
 * dash *inside* one keyword, and splitting on it would invent a
 * keyword boundary the court did not draw.
 */
const KEYWORD_SEPARATOR = new RegExp(`\u00a0${KEYWORD_DASH} `, "u");

/** Fallback for documents whose separator carries ordinary spaces. */
const LOOSE_KEYWORD_SEPARATOR = new RegExp(`\\s${KEYWORD_DASH}\\s`, "u");

/**
 * The separator a chain sets between its keywords, and whether a
 * hyphen-like character between spaces was left inside a keyword.
 *
 * An en or em dash separates as it always has. A hyphen-like character
 * separates only when it is the chain's one separator: no en or em dash
 * separates the chain, and every hyphen-like character standing between
 * whitespace is the same character in the Court's separator spacing, a
 * no-break space before it and an ordinary space after. One inside a word
 * (`într‑un`, `COVID‑19`, `‑järjestely`) has no space on one side and is
 * not a candidate. Any other spaced one is kept inside its keyword and
 * reported: the chain is not split on a guess.
 */
const keywordSeparatorOf = (
  inner: string,
): { separator: RegExp | null; keptWhole: boolean; joinsAtWord: boolean } => {
  const matches = Array.from(inner.matchAll(SPACED_AMBIGUOUS_DASH));
  const spaced = matches.map(([dash]) => dash);
  // A suspended compound reads `Privacy Shield ‑ ja Safe Harbour ‑järjestely`
  // with the same spacing as a separator. The segment after such a hyphen,
  // up to the next one, is a compound's second half when it opens with a
  // joining word and leaves a half open, and the start of a keyword otherwise.
  const segments = matches.map(({ 0: dash, index }, position) =>
    inner.slice(
      index + dash.length,
      matches.at(position + 1)?.index ?? inner.length,
    ),
  );
  const joinsAtWord = segments.some((segment) => JOINING_WORD.test(segment));
  const joinsCompound = segments.some(
    (segment) => JOINING_WORD.test(segment) && SUSPENDED_HALF.test(segment),
  );
  if (KEYWORD_SEPARATOR.test(inner)) {
    return {
      separator: KEYWORD_SEPARATOR,
      keptWhole: spaced.length > 0,
      joinsAtWord: false,
    };
  }
  if (LOOSE_KEYWORD_SEPARATOR.test(inner)) {
    return {
      separator: LOOSE_KEYWORD_SEPARATOR,
      keptWhole: spaced.length > 0,
      joinsAtWord: false,
    };
  }
  const [first] = spaced;
  if (first === undefined) {
    return { separator: null, keptWhole: false, joinsAtWord };
  }
  const courtSpacing =
    first.startsWith(NO_BREAK_SPACE) &&
    first.endsWith(" ") &&
    spaced.every((dash) => dash === first) &&
    !joinsCompound;
  return courtSpacing
    ? { separator: new RegExp(first, "u"), keptWhole: false, joinsAtWord }
    : { separator: null, keptWhole: true, joinsAtWord };
};

/** What the suspended-compound rule did with a chain it had to decide. */
export type KeywordJoiningDecision = "kept-whole" | "split";

const joiningDecisionOf = ({
  keptWhole,
  joinsAtWord,
}: {
  keptWhole: boolean;
  joinsAtWord: boolean;
}): KeywordJoiningDecision | null => {
  if (!joinsAtWord) {
    return null;
  }
  return keptWhole ? "kept-whole" : "split";
};

/** The keyword line in either markup: `coj-index`, or the Court's `C71Indicateur`. */
const KEYWORD_CHAIN_SELECTOR = `${sel(CLASS.index)}, .${COURT_KEYWORD_CLASS}`;

/**
 * The keyword line is a bracketed chain of subject-matter keywords, the
 * same list the publisher marks up as `INDEX/KEYWORD` in Formex.
 */
const extractKeywords = (
  $document: cheerio.Cheerio<AnyNode>,
): {
  keywords: string[];
  keptWhole: boolean;
  joining: KeywordJoiningDecision | null;
} => {
  // Read the raw text rather than `textOf`: the separator is defined by
  // its exact spacing, which whitespace collapsing would destroy.
  const raw = visibleHtmlText(
    $document.find(KEYWORD_CHAIN_SELECTOR).first(),
  ).trim();
  if (!raw) {
    return { keywords: [], keptWhole: false, joining: null };
  }
  const inner = raw.replace(CHAIN_DELIMITERS, "");
  const chain = keywordSeparatorOf(inner);
  const { separator, keptWhole } = chain;
  const joining = joiningDecisionOf(chain);
  if (separator === null) {
    const whole = inner.replace(/\s+/gu, " ").trim();
    return { keywords: whole.length > 0 ? [whole] : [], keptWhole, joining };
  }

  const keywords: string[] = [];
  let previousSeparator = "";
  // Capture each separator, so a dash that closes a range keeps its spacing.
  for (const [index, piece] of inner
    .split(new RegExp(`(${separator.source})`, "u"))
    .entries()) {
    if (index % 2 === 1) {
      previousSeparator = piece;
      continue;
    }
    const last = keywords.at(-1);
    // A bare number after a dash closes a range inside the keyword before
    // it (`Artikli 1 lõiked 1 – 3`, paragraphs 1 to 3): a number alone is
    // never a keyword of its own.
    if (last !== undefined && BARE_NUMBER.test(piece.trim())) {
      keywords[keywords.length - 1] = `${last}${previousSeparator}${piece}`;
    } else {
      keywords.push(piece);
    }
  }
  return {
    keywords: keywords
      .map((part) => part.replace(/\s+/gu, " ").trim())
      .filter((part) => part.length > 0),
    keptWhole,
    joining,
  };
};

/** A number with nothing else: the end of a range, not a keyword. */
const BARE_NUMBER = /^\d{1,4}$/u;

/**
 * Whether a normalized historical payload lost spacing that determines ECJ
 * keyword boundaries. The old sourceRaw path converted NBSP to ordinary
 * spaces before upload; once that has happened, a loose space-dash-space in
 * the keyword chain can be either a separator or part of one Latvian keyword.
 */
/**
 * Whether this manifestation carries a keyword chain at all.
 *
 * Both spellings of the class, because an inventory that asked only about the
 * modern one would declare every pre-version-9 document as stating no
 * keywords while the parser reads them.
 */
const KEYWORD_CLASS_TOKEN = `(?:(?:${CLASS_PREFIX})?${CLASS.index}|${COURT_KEYWORD_CLASS})`;
const KEYWORD_CLASS_ATTR = new RegExp(
  `\\bclass\\s*=\\s*(?:"(?:[^"]*\\s)?${KEYWORD_CLASS_TOKEN}(?:\\s[^"]*)?"|'(?:[^']*\\s)?${KEYWORD_CLASS_TOKEN}(?:\\s[^']*)?')`,
  "u",
);

const RESTORE_AMBIGUOUS_DASH_SPACING = new RegExp(
  `[^\\S\\u00a0](${AMBIGUOUS_KEYWORD_DASH})\\s`,
  "gu",
);

export const ecjStatesKeywordChain = (html: string): boolean =>
  KEYWORD_CLASS_ATTR.test(html);

const keywordSpacingLost = (raw: string): boolean => {
  if (raw.length === 0 || KEYWORD_SEPARATOR.test(raw)) {
    return false;
  }
  if (LOOSE_KEYWORD_SEPARATOR.test(raw)) {
    return true;
  }
  if (!SPACED_AMBIGUOUS_DASH_AFTER_SPACE.test(raw)) {
    return false;
  }
  // A flattened chain only lost its boundary when restoring the Court's
  // no-break spacing would actually split it.
  const inner = raw.replace(CHAIN_DELIMITERS, "");
  const restored = inner.replaceAll(
    RESTORE_AMBIGUOUS_DASH_SPACING,
    (_match, dash: string) => `${NO_BREAK_SPACE}${dash} `,
  );
  return keywordSeparatorOf(restored).separator !== null;
};

/**
 * Whether a copy whose no-break spaces were flattened lost the chain's
 * separators. Read from a document loaded once, so a caller that checks
 * before parsing can hand the same load to the parse.
 */
export const ecjKeywordSpacingNeedsVerbatim = (
  document: EcjLoadedDocument,
): boolean =>
  keywordSpacingLost(
    visibleHtmlText(document.$(KEYWORD_CHAIN_SELECTOR).first()).trim(),
  );

// ── Block building ─────────────────────────────────────────

type Zone = "header" | "body" | "operative" | "footnotes" | "contents";

/**
 * Which of the publisher's two markups the document is in.
 *
 * `classed` is converter output: the class vocabulary, marker cells with
 * `pointN` anchors. `legacy` is the oldest layout, `div.listNotice >
 * div.texte`, which carries none of that: its paragraphs are bare `<p>`s
 * with the number printed as text, and its sections are named only by the
 * publisher's anchors (`<a name="MO"/>`).
 */
type Layout = "classed" | "legacy";

type BlockBuilder = {
  blocks: Block[];
  /** Sequence number for blocks without a publisher anchor. */
  sequence: number;
  /** Monotonic id counter, independent of anchor naming. */
  counter: number;
  zone: Zone;
  /** True while no block other than a title line has been emitted. */
  inTitleRun: boolean;
  layout: Layout;
  /**
   * Whether the document's `pointN` anchors number its paragraphs. They
   * do unless an id repeats: a decision whose operative part and summary
   * each count from 1 holds lists, and a number that names two passages
   * names none of them.
   */
  pointsAreNumbering: boolean;
  /** How this walk treats numbers the oldest layout prints. */
  printedNumbers: PrintedNumbering;
  /** A printed report page marker waiting for the block it precedes. */
  pendingPage: string | undefined;
  /** The lines of the Court's own HTML that set the decision title. */
  courtTitleLines: ReadonlySet<AnyNode>;
  /** `pointN` anchors already given to a block of the Court's own HTML. */
  courtPointAnchors: Set<string>;
  /**
   * The older layout's rows its own table of contents proves to be headings.
   * Empty where the document prints none.
   */
  contentsHeadings: ReadonlyMap<AnyNode, HeadingLevel>;
};

/**
 * The plain centred line the Court's own HTML sets its title lines in:
 * `C19Centre` in judgments and orders, `C36Centre` in opinions. The bold
 * and spaced centred lines (`C37Centregras`, the case and the parties) are
 * not the title.
 */
const COURT_TITLE_CLASS = /^C\d{2}Centre$/u;

/**
 * The decision title of the Court's own HTML: its first run of consecutive
 * plain centred lines (`JUDGMENT OF THE COURT (Fifth Chamber)` / `1 October
 * 2026 (*)`). A line ahead of the run (`Provisional text`, the summary
 * the oldest documents open with) is not part of it, and the later centred
 * lines (`v`, `THE COURT,`) come after other paragraphs.
 */
const courtTitleLinesOf = (
  $: cheerio.CheerioAPI,
  children: readonly AnyNode[],
): ReadonlySet<AnyNode> => {
  const isTitleLine = (child: AnyNode): boolean =>
    classListOf($(child)).some((name) => COURT_TITLE_CLASS.test(name)) &&
    visibleHtmlText($(child)).trim().length > 0;
  // The source's indentation between the lines is no line of its own.
  const lines = children.filter(
    (child) => !(isText(child) && child.data.trim() === ""),
  );
  const first = lines.findIndex((child) => isTitleLine(child));
  const end = lines.findIndex(
    (child, index) => index > first && !isTitleLine(child),
  );
  return new Set(
    first === -1 ? [] : lines.slice(first, end === -1 ? undefined : end),
  );
};

/**
 * A number printed at the start of one of the oldest layout's paragraphs,
 * which may be the Court's numbering or may not: a quoted list item, a
 * date, an amount.
 */
type PrintedNumberCandidate = {
  /** The paragraph's position among the walked elements. */
  index: number;
  number: number;
  /** `2. Text` is dotted; `2 Text` and `2TEXT` are bare. */
  marker: "dotted" | "bare";
  /** The text after the number reads as a month and a year (`1 May 2000`). */
  dated: boolean;
};

/**
 * Which printed numbers are the Court's can only be told from the whole
 * sequence, so the oldest layout is walked twice: a `survey` collects every
 * candidate, and the `settled` walk numbers the paragraphs at the positions
 * `settlePrintedNumbers` chose.
 */
type PrintedNumbering =
  | { type: "survey"; candidates: PrintedNumberCandidate[] }
  | { type: "settled"; numbers: ReadonlyMap<number, number> };

const nextId = (builder: BlockBuilder): string => {
  builder.counter += 1;
  return `b${builder.counter}`;
};

const nextAnchor = (builder: BlockBuilder, prefix: string): string => {
  builder.sequence += 1;
  return `${prefix}-${builder.sequence}`;
};

/**
 * Roles are derived from position, never from wording. The zones a CJEU
 * document goes through are: header (up to the first numbered
 * paragraph), body, operative part (after the last numbered paragraph)
 * and the footnote list. `role` is omitted rather than set to
 * `"unknown"` so the reader falls back to plain body styling.
 */
const roleOf = (zone: Zone, signature = false): { role?: ParagraphRole } => {
  if (signature) {
    return { role: "signature" };
  }
  if (zone === "header") {
    return { role: "intro" };
  }
  if (zone === "operative") {
    return { role: "holding" };
  }
  if (zone === "contents") {
    // The converter's table of contents, appended after the signatures:
    // publisher navigation printed after the decision, never head matter.
    return { role: "publisher-note" };
  }
  return {};
};

/**
 * The block's inlines with a waiting page marker in front. The marker is
 * zero-width on the text axis, so the plain text is unchanged.
 */
const withPendingPage = (
  builder: BlockBuilder,
  inlines: Inline[],
): Inline[] => {
  const page = builder.pendingPage;
  if (page === undefined) {
    return inlines;
  }
  builder.pendingPage = undefined;
  return [{ type: "page-anchor", label: page }, ...inlines];
};

const pushHeading = (
  builder: BlockBuilder,
  heading: Omit<HeadingBlock, "id" | "anchorId" | "type">,
): void => {
  builder.blocks.push({
    id: nextId(builder),
    anchorId: nextAnchor(builder, "h"),
    type: "heading",
    ...heading,
    inlines: withPendingPage(builder, heading.inlines),
  });
};

const pushParagraph = (
  builder: BlockBuilder,
  paragraph: Omit<ParagraphBlock, "id" | "anchorId" | "type"> & {
    anchorId?: string;
  },
): void => {
  const { anchorId, ...rest } = paragraph;
  builder.blocks.push({
    id: nextId(builder),
    anchorId: anchorId ?? nextAnchor(builder, "p"),
    type: "paragraph",
    ...rest,
    inlines: withPendingPage(builder, rest.inlines),
  });
};

/**
 * Expand block containers into the element list, depth first.
 *
 * The Publications Office's oldest XHTML wraps a whole decision in
 * `div.listNotice > div.texte`. Walking those wrappers in place would
 * give every element inside them the wrapper's own position, and
 * position is what separates the operative part from the body — so the
 * document is flattened first and every element gets a real one.
 */
const flattenChildren = (
  $: cheerio.CheerioAPI,
  elements: readonly AnyNode[],
): AnyNode[] => {
  const flat: AnyNode[] = [];
  for (const element of elements) {
    const $element = $(element);
    if (isTag(element) && $element.children("p, div, table").length > 0) {
      // The oldest layout's section anchors are written `<a name="MO"/>`,
      // which an HTML parser reads as an open `<a>` holding the whole
      // section. The anchor is kept ahead of its contents, as the marker
      // that opens the section, and the contents are walked as usual.
      if (sectionAnchorZone(element) !== undefined) {
        flat.push(element);
      }
      pushEach(flat, flattenChildren($, $element.contents().toArray()));
      continue;
    }
    flat.push(element);
  }
  return flat;
};

const buildBlocks = (
  $: cheerio.CheerioAPI,
  $document: cheerio.Cheerio<AnyNode>,
): Block[] => {
  const children = flattenChildren($, $document.contents().toArray());
  const pointIds = $document
    .find(sel(CLASS.count))
    .toArray()
    .flatMap((marker) => {
      const id = $(marker).attr("id") ?? "";
      return POINT_ID.test(id) ? [id] : [];
    });
  const layout =
    $document.find(LEGACY_DOCUMENT_CONTAINER).length > 0 ? "legacy" : "classed";
  const pointsAreNumbering = new Set(pointIds).size === pointIds.length;
  const courtTitleLines = courtTitleLinesOf($, children);
  const contentsHeadings = contentsHeadingsOf($, $document);

  // The operative part is everything between the last numbered
  // paragraph and the signature/footnote tail. Locating its start needs
  // a look-ahead, so resolve it before the forward walk.
  const lastPointIndex = pointsAreNumbering
    ? children.findLastIndex((child) =>
        $(child)
          .find(sel(CLASS.count))
          .toArray()
          .some((marker) => POINT_ID.test($(marker).attr("id") ?? "")),
      )
    : -1;

  const walk = (printedNumbers: PrintedNumbering): Block[] => {
    const builder: BlockBuilder = {
      blocks: [],
      sequence: 0,
      counter: 0,
      zone: "header",
      inTitleRun: true,
      layout,
      pointsAreNumbering,
      printedNumbers,
      pendingPage: undefined,
      courtTitleLines,
      courtPointAnchors: new Set(),
      contentsHeadings,
    };
    for (const [index, child] of children.entries()) {
      visitChild({ $, builder, $el: $(child), index, lastPointIndex });
    }
    return builder.blocks;
  };

  if (layout === "classed") {
    return unmarkOperativeFormula(
      walk({ type: "settled", numbers: new Map() }),
    );
  }
  const candidates: PrintedNumberCandidate[] = [];
  walk({ type: "survey", candidates });
  return unmarkOperativeFormula(
    walk({
      type: "settled",
      numbers: settlePrintedNumbers(candidates),
    }),
  );
};

const tagNameOf = (node: AnyNode | undefined): string | undefined =>
  node !== undefined && isTag(node) ? node.tagName : undefined;

const classListOf = (el: cheerio.Cheerio<AnyNode>): string[] =>
  (el.attr("class") ?? "")
    .split(/\s+/u)
    .filter(Boolean)
    .map((name) =>
      name.startsWith(CLASS_PREFIX) ? name.slice(CLASS_PREFIX.length) : name,
    );

/**
 * One title the court sets over several lines ("OPINION OF ADVOCATE
 * GENERAL" / "KOKOTT" / "delivered on 26 April 2018", or the chamber and the
 * date): the line joins the decision title before it, its printed lines kept
 * apart. Returns whether the line was folded.
 */
const foldTitleLine = (builder: BlockBuilder, inlines: Inline[]): boolean =>
  builder.inTitleRun && joinTitleLine(builder, inlines);

/** The line joined to the decision title just before it, if there is one. */
const joinTitleLine = (builder: BlockBuilder, inlines: Inline[]): boolean => {
  const previous = builder.blocks.at(-1);
  if (previous?.type !== "heading" || previous.role !== "decision-title") {
    return false;
  }
  const folded: Inline[] = [
    ...previous.inlines,
    { type: "line-break" },
    ...inlines,
  ];
  builder.blocks[builder.blocks.length - 1] = {
    ...previous,
    inlines: folded,
    plainText: inlinesToPlainText(folded),
  };
  // The line still takes its place in the anchor sequence, so every later
  // block keeps the anchor a link or an annotation already names.
  nextAnchor(builder, "h");
  return true;
};

/**
 * A table-of-contents entry at any depth: `coj-NTOC2`, `coj-NTOC3`, … in the
 * converter's current layout, `CTOC1`, `CTOC2`, … in the Court's older one.
 */
const CONTENTS_ENTRY_CLASS = /^[CN]TOC(?<depth>\d+)$/u;

/** The container the Court's older layout sets its table of contents in. */
const CONTENTS_CONTAINER_CLASS = "toc";

/**
 * The one reading of a contents entry, by its class whatever holds it: what
 * it names is walked as a contents line and proves the headings it lists.
 */
const contentsEntryDepth = (
  $el: cheerio.Cheerio<AnyNode>,
): ReturnType<typeof classDepth> =>
  classDepth(classListOf($el), CONTENTS_ENTRY_CLASS);

const isContentsEntry = ($el: cheerio.Cheerio<AnyNode>): boolean =>
  contentsEntryDepth($el) !== undefined;

/**
 * Whether an element is a line of the Court's own table of contents. Its
 * older layout sets the contents in a `div.toc`; the walk unwraps the
 * container, so each of its lines is asked here. The Court's other HTML
 * prints the same entries with no container, under a centred line of their
 * own, which is not one of the decision title's.
 */
const isCourtContentsLine = (
  $: cheerio.CheerioAPI,
  { courtTitleLines }: Pick<BlockBuilder, "courtTitleLines">,
  $el: cheerio.Cheerio<AnyNode>,
): boolean => {
  if (isContentsEntry($el)) {
    return true;
  }
  if (
    $el
      .parents("div")
      .toArray()
      .some(
        (container) =>
          classListOf($(container)).includes(CONTENTS_CONTAINER_CLASS) &&
          $(container)
            .find("p")
            .toArray()
            .some((paragraph) => isContentsEntry($(paragraph))),
      )
  ) {
    return true;
  }
  const node = $el.get(0);
  if (
    node === undefined ||
    courtTitleLines.has(node) ||
    !classListOf($el).some((name) => COURT_TITLE_CLASS.test(name))
  ) {
    return false;
  }
  const next = $el
    .nextAll()
    .toArray()
    .find((sibling) => textOf($(sibling)) !== "");
  return next !== undefined && isContentsEntry($(next));
};

/** Text compared without whitespace, so a line break or a no-break space never decides. */
const comparableTitle = (text: string): string => text.replaceAll(/\s+/gu, "");

/** The page number a contents entry closes on. */
const CONTENTS_PAGE_NUMBER = / ?\d{1,4}$/u;

/** A heading's text as one side prints it: an entry or a row can have two readings. */
type ContentsTitles = readonly string[];

type ContentsEntry = { titles: ContentsTitles; level: HeadingLevel };

/**
 * The entries of the document's own table of contents, in the order printed,
 * with a container around them or without. An entry closes on its page number,
 * but a heading may itself end in digits where the contents print no pages, so
 * both readings are kept.
 */
const contentsEntriesOf = (
  $: cheerio.CheerioAPI,
  $document: cheerio.Cheerio<AnyNode>,
): ContentsEntry[] =>
  $document
    .find("[class*='TOC']")
    .toArray()
    .flatMap((line) => {
      const depth = contentsEntryDepth($(line));
      if (depth === undefined) {
        return [];
      }
      const text = textOf($(line));
      return [
        {
          titles: [
            comparableTitle(text.replace(CONTENTS_PAGE_NUMBER, "")),
            comparableTitle(text),
          ],
          level: toHeadingLevel(depth),
        },
      ];
    });

/** The cell's text without its footnote calls, which a table of contents leaves out. */
const textWithoutNoteCalls = (
  $: cheerio.CheerioAPI,
  $cell: cheerio.Cheerio<AnyNode>,
): string => {
  const $copy = $cell.clone();
  $copy.find("a[href]").each((_, anchor) => {
    const $anchor = $(anchor);
    if (isNoteCallHref($anchor.attr("href") ?? "")) {
      $anchor.remove();
    }
  });
  return textOf($copy);
};

type MarkerRow = { row: AnyNode; titles: ContentsTitles };

/** The older layout's marker rows, in document order, as a contents entry would print each. */
const olderLayoutMarkerRows = (
  $: cheerio.CheerioAPI,
  $document: cheerio.Cheerio<AnyNode>,
): MarkerRow[] =>
  $document
    .find(`.${CLASS.count}`)
    .toArray()
    .flatMap((marker) => {
      const row = $(marker).closest("tr").get(0);
      const [markerCell, contentCell] =
        row === undefined ? [] : $(row).children("td, th").toArray();
      if (
        row === undefined ||
        markerCell === undefined ||
        contentCell === undefined ||
        $(marker).closest("td, th").get(0) !== markerCell
      ) {
        return [];
      }
      const printed = textOf($(markerCell));
      return [
        {
          row,
          titles: [
            comparableTitle(`${printed}${textOf($(contentCell))}`),
            comparableTitle(
              `${printed}${textWithoutNoteCalls($, $(contentCell))}`,
            ),
          ],
        },
      ];
    });

type Titled = { titles: ContentsTitles };

const sharesTitle = (left: Titled, right: Titled): boolean =>
  left.titles.some((title) => right.titles.includes(title));

/**
 * How many entries the first `i` entries and the first `j` rows match in
 * order, for every `i` and `j`.
 */
const matchedInOrder = (
  entries: readonly Titled[],
  rows: readonly Titled[],
): ((entryCount: number, rowCount: number) => number) => {
  const lengths: number[][] = [rows.map(() => 0)];
  const lengthAt = (entryCount: number, rowCount: number): number =>
    rowCount === 0 ? 0 : (lengths[entryCount]?.[rowCount - 1] ?? 0);
  for (const [entryIndex, entry] of entries.entries()) {
    const current: number[] = [];
    lengths.push(current);
    for (const [rowIndex, row] of rows.entries()) {
      current.push(
        sharesTitle(entry, row)
          ? lengthAt(entryIndex, rowIndex) + 1
          : Math.max(
              lengthAt(entryIndex, rowIndex + 1),
              lengthAt(entryIndex + 1, rowIndex),
            ),
      );
    }
  }
  return lengthAt;
};

/**
 * The marker rows the document's own table of contents proves to be its
 * headings, each at the depth its entry gives.
 *
 * The contents and the headings run in one order, so the two are matched as
 * sequences, each entry and each row once. The contents repeat titles
 * ("Findings of the Court"), and a quoted statute sets headings of its own in
 * the same rows; its place in the order tells one from another. An entry whose
 * heading the body prints differently is passed over. A row is taken only
 * where every best match takes it: two rows that fit one place in the order
 * are told apart by nothing in the document, so neither becomes a heading.
 *
 * A document that prints no contents proves no heading, and its rows stay as
 * they are read.
 */
const contentsHeadingsOf = (
  $: cheerio.CheerioAPI,
  $document: cheerio.Cheerio<AnyNode>,
): ReadonlyMap<AnyNode, HeadingLevel> => {
  const headings = new Map<AnyNode, HeadingLevel>();
  const entries = contentsEntriesOf($, $document);
  if (entries.length === 0) {
    return headings;
  }
  const listed = new Set(entries.flatMap(({ titles }) => titles));
  const rows = olderLayoutMarkerRows($, $document).filter(({ titles }) =>
    titles.some((title) => listed.has(title)),
  );
  const before = matchedInOrder(entries, rows);
  const after = matchedInOrder(entries.toReversed(), rows.toReversed());
  const total = before(entries.length, rows.length);

  // Every best match takes one pair at each place in the order.
  const fitting = entries.flatMap((entry, entryIndex) =>
    rows.flatMap((row, rowIndex) => {
      const place = before(entryIndex, rowIndex);
      const rest = after(
        entries.length - entryIndex - 1,
        rows.length - rowIndex - 1,
      );
      return sharesTitle(entry, row) && place + 1 + rest === total
        ? [{ place, row: row.row, level: entry.level }]
        : [];
    }),
  );
  for (const pairs of Map.groupBy(fitting, ({ place }) => place).values()) {
    const [pair] = pairs;
    if (
      pair !== undefined &&
      pairs.every(({ row, level }) => row === pair.row && level === pair.level)
    ) {
      headings.set(pair.row, pair.level);
    }
  }
  return headings;
};

/** A table whose every paragraph is a contents entry. */
const isContentsTable = (
  $: cheerio.CheerioAPI,
  $el: cheerio.Cheerio<AnyNode>,
): boolean => {
  const paragraphs = $el.find("p").toArray();
  return (
    paragraphs.length > 0 &&
    paragraphs.every((paragraph) => isContentsEntry($(paragraph)))
  );
};

/**
 * Leading printed paragraph number of a numbered point: `1 ` in judgments
 * (`C01PointnumeroteAltN`), `1. ` in opinions (`C01PointAltN`).
 */
const CURIA_LEADING_NUMBER_RE = /^\s*(?<number>\d+)\.?[\s\u00a0]+/u;

/** A numbered point of the Court's own HTML, in either spelling. */
const COURT_POINT_CLASS = /^c\d{2}point(?:numerote)?altn$/u;

/** The sentence introducing the ruling: `C41DispositifIntroduction`. */
const COURT_RULING_INTRODUCTION = /^c\d{2}dispositifintroduction$/u;

/** A ruling line: `C08Dispositif`, or `C30Dispositifalinea` for an unnumbered one. */
const COURT_RULING = /^c\d{2}dispositif(?:alinea)?$/u;

type CuriaParagraphOptions = {
  builder: BlockBuilder;
  $el: cheerio.Cheerio<AnyNode>;
  classes: readonly string[];
  inlines: Inline[];
  plainText: string;
};

/**
 * Handle CURIA HTML CSS classes (`C04Titre*`, `C75Debutdesmotifs`, `C19Centre`,
 * `C08Dispositif`, `C77Signatures*`, `C01PointnumeroteAltN`). Returns true when
 * the element was emitted.
 */
const visitCuriaClassedParagraph = ({
  builder,
  $el,
  classes,
  inlines,
  plainText,
}: CuriaParagraphOptions): boolean => {
  const lowerClasses = classes.map((name) => name.toLowerCase());
  const curiaHeadingMatch = lowerClasses
    .map((name) => /^c\d{2}titre(?:numerote)?(?<depth>\d+)$/u.exec(name))
    .find((match) => match !== null);
  if (
    curiaHeadingMatch !== undefined ||
    lowerClasses.includes("c75debutdesmotifs") ||
    lowerClasses.includes("s48titre")
  ) {
    builder.zone = "body";
    const depth = curiaHeadingMatch?.groups?.["depth"];
    pushHeading(builder, {
      level: toHeadingLevel(
        depth === undefined ? 2 : parseIntegerToken(depth).unwrapOr(2),
      ),
      role: "section-heading",
      inlines,
      plainText,
    });
    return true;
  }
  const node = $el.get(0);
  if (node !== undefined && builder.courtTitleLines.has(node)) {
    // The title over several lines is one heading, its lines kept apart.
    if (joinTitleLine(builder, inlines)) {
      return true;
    }
    pushHeading(builder, {
      level: 1,
      role: "decision-title",
      inlines,
      plainText,
    });
    return true;
  }
  if (
    (lowerClasses.includes("c19centre") ||
      lowerClasses.includes("s73alineacentregras")) &&
    builder.courtTitleLines.size === 0 &&
    builder.zone === "header" &&
    builder.blocks.length === 0
  ) {
    pushHeading(builder, {
      level: 1,
      role: "decision-title",
      inlines,
      plainText,
    });
    return true;
  }
  if (lowerClasses.some((name) => COURT_RULING_INTRODUCTION.test(name))) {
    // `On those grounds,` opens the operative part as its heading, as the
    // converter's unmarked opening row does; the lines that finish the
    // sentence (`THE GENERAL COURT`, `hereby:`) are unmarked after the walk.
    builder.zone = "operative";
    pushHeading(builder, {
      level: 1,
      role: "section-heading",
      inlines,
      plainText,
    });
    return true;
  }
  if (lowerClasses.some((name) => COURT_RULING.test(name))) {
    builder.zone = "operative";
    pushParagraph(builder, { ...roleOf("operative"), inlines, plainText });
    return true;
  }
  if (lowerClasses.some((name) => name.startsWith("c77signatures"))) {
    pushParagraph(builder, {
      ...roleOf(builder.zone, true),
      inlines,
      plainText,
    });
    return true;
  }
  if (!lowerClasses.some((name) => COURT_POINT_CLASS.test(name))) {
    return false;
  }
  builder.zone = "body";
  // The class numbers the paragraph; the oldest documents print the number
  // without a `pointN` anchor. Where both are there they must agree: a
  // paragraph whose marker says otherwise keeps its words and no number.
  const printed = CURIA_LEADING_NUMBER_RE.exec(plainText)?.groups?.["number"];
  const anchored = $el
    .find("a[name]")
    .toArray()
    .map((anchor) =>
      POINT_ID.exec(isTag(anchor) ? (anchor.attribs["name"] ?? "") : ""),
    )
    .find((match) => match !== null)?.groups?.["number"];
  const curiaPoint = anchored ?? printed;
  if (curiaPoint !== undefined) {
    const pointNum = parseIntegerToken(curiaPoint).unwrapOr(0);
    const { line } = stripInlineLinePrefix(
      normalizeInlineLine(inlines),
      CURIA_LEADING_NUMBER_RE,
    );
    if (
      pointNum > 0 &&
      printed === String(pointNum) &&
      line.inlines.length > 0 &&
      line.plainText.length > 0
    ) {
      // A number that names two passages names none of them: the second
      // keeps its number and takes a sequenced anchor.
      const sequenced = nextAnchor(builder, "p");
      const pointAnchor = `point${pointNum}`;
      const anchorId = builder.courtPointAnchors.has(pointAnchor)
        ? sequenced
        : pointAnchor;
      builder.courtPointAnchors.add(pointAnchor);
      pushParagraph(builder, {
        anchorId,
        number: pointNum,
        inlines: line.inlines,
        plainText: line.plainText,
      });
      return true;
    }
  }
  pushParagraph(builder, { inlines, plainText });
  return true;
};

type VisitChildOptions = {
  $: cheerio.CheerioAPI;
  builder: BlockBuilder;
  $el: cheerio.Cheerio<AnyNode>;
  index: number;
  lastPointIndex: number;
};

const visitChild = ({
  $,
  builder,
  $el,
  index,
  lastPointIndex,
}: VisitChildOptions): void => {
  const node = $el.get(0);
  const tag = tagNameOf(node);
  const classes = classListOf($el);

  // `<hr class="coj-note">` opens the footnote list.
  if (tag === "hr") {
    builder.zone = "footnotes";
    return;
  }

  // The oldest layout names its sections only by the publisher's anchor
  // codes, which are the same in every language. The anchor's contents,
  // if the HTML parser put the section inside it, follow it in the walk.
  const sectionZone = node === undefined ? undefined : sectionAnchorZone(node);
  if (sectionZone !== undefined) {
    builder.zone = sectionZone;
    return;
  }

  if (tag === "table" && isContentsTable($, $el)) {
    // The table of contents the converter appends after the signatures
    // lists the headings above; it neither opens nor continues the
    // operative part, so the zone it interrupts resumes after it.
    const resumed = builder.zone;
    builder.zone = "contents";
    visitTable($, builder, $el);
    builder.zone = resumed;
    builder.inTitleRun = false;
    return;
  }

  if (builder.zone !== "contents" && isCourtContentsLine($, builder, $el)) {
    // The Court's own table of contents, after the signatures too: each
    // line is read in the contents zone and the zone it interrupts resumes.
    const resumed = builder.zone;
    builder.zone = "contents";
    visitChild({ $, builder, $el, index, lastPointIndex });
    builder.zone = resumed;
    builder.inTitleRun = false;
    return;
  }

  if (tag === "table") {
    // A document with no numbered paragraphs has no operative part to
    // find; without this guard `index > -1` would mark its very first
    // table as the ruling.
    const opensOperativePart =
      builder.zone !== "footnotes" &&
      builder.zone !== "operative" &&
      lastPointIndex >= 0 &&
      index > lastPointIndex;
    if (opensOperativePart) {
      builder.zone = "operative";
    }
    const before = builder.blocks.length;
    visitTable($, builder, $el);
    if (opensOperativePart && opensWithUnmarkedRow($, $el)) {
      promoteToHeading(builder, before);
    }
    builder.inTitleRun = false;
    return;
  }

  if (node !== undefined && isText(node)) {
    const inlines: Inline[] = [];
    appendTextInline(inlines, node.data);
    const normalizedInlines = collapseWhitespace(inlines);
    const plainText = inlinesToPlainText(normalizedInlines);
    if (!plainText) {
      return;
    }
    builder.inTitleRun = false;
    pushParagraph(builder, {
      ...roleOf(builder.zone),
      inlines: normalizedInlines,
      plainText,
    });
    return;
  }

  if (builder.layout === "legacy" && isContentsLine($, $el)) {
    return;
  }

  // Every other element falls through to the paragraph path rather
  // than being skipped. Losing text is the one failure this parser
  // must not have; rendering it with the wrong shape is recoverable.
  const inlines = walkEcjInlines($, $el);
  const plainText = inlinesToPlainText(inlines);
  if (!plainText) {
    return;
  }

  // The oldest layout drops the class vocabulary entirely and marks
  // its sections with semantic heading tags. It never emits `h1`, so
  // its `h2` is the document's top level.
  const tagLevel = HEADING_TAGS.get(tag ?? "");
  if (tagLevel !== undefined) {
    pushHeading(builder, {
      level: tagLevel,
      role: "section-heading",
      inlines,
      plainText,
    });
    builder.inTitleRun = false;
    return;
  }

  if (classes.includes(CLASS.title)) {
    if (foldTitleLine(builder, inlines)) {
      return;
    }
    pushHeading(builder, {
      level: 1,
      role: builder.inTitleRun ? "decision-title" : "section-heading",
      inlines,
      plainText,
    });
    return;
  }

  builder.inTitleRun = false;

  const grseqDepth = classDepth(classes, GRSEQ_CLASS);
  if (grseqDepth !== undefined) {
    pushHeading(builder, {
      level: toHeadingLevel(grseqDepth),
      role: "section-heading",
      inlines,
      plainText,
    });
    return;
  }

  const numberedLevel = sectionHeadingLevel($el, classes);
  if (numberedLevel !== undefined) {
    pushHeading(builder, {
      level: numberedLevel,
      role: "section-heading",
      inlines,
      plainText,
    });
    return;
  }

  if (
    visitCuriaClassedParagraph({ builder, $el, classes, inlines, plainText })
  ) {
    return;
  }

  emitRemainingParagraph({
    builder,
    $el,
    tag,
    classes,
    inlines,
    plainText,
    index,
  });
};

const emitRemainingParagraph = ({
  builder,
  $el,
  tag,
  classes,
  inlines,
  plainText,
  index,
}: {
  builder: BlockBuilder;
  $el: cheerio.Cheerio<AnyNode>;
  tag: string | undefined;
  classes: readonly string[];
  inlines: Inline[];
  plainText: string;
  index: number;
}): void => {
  if (builder.layout === "legacy" && tag === "p") {
    visitLegacyParagraph(builder, inlines, index);
    return;
  }

  if (builder.zone === "footnotes" && classes.includes(CLASS.note)) {
    pushFootnote(builder, $el, { inlines, plainText });
    return;
  }

  if (
    builder.zone === "footnotes" &&
    (classes.some((name) => COURT_FOOTNOTE_CLASS.test(name)) ||
      (tag === "dl" && classes.length === 0))
  ) {
    pushCourtFootnote(builder, $el, inlines);
    return;
  }

  // The Court's own HTML sets the line stating the delivery in the class of
  // any plain line. The ruling ends where the judges sign, so a plain line
  // after a signature goes on with the signing.
  const previous = builder.blocks.at(-1);
  const signing =
    builder.zone === "operative" &&
    previous?.type === "paragraph" &&
    previous.role === "signature";
  pushParagraph(builder, {
    ...roleOf(builder.zone, signing),
    inlines,
    plainText,
  });
};

/**
 * One entry of the footnote list (`<p class="note">(<span class="note"><a
 * id="t-…">1</a></span>)\tText</p>`): a footnote block keyed by the anchor
 * the body's reference points at, its printed mark as the label. An entry
 * continued in a further paragraph without its own anchor shares the note it
 * continues.
 */
const pushFootnote = (
  builder: BlockBuilder,
  $el: cheerio.Cheerio<AnyNode>,
  { inlines, plainText }: { inlines: Inline[]; plainText: string },
): void => {
  const anchor = $el.find("a[id]").first();
  const noteId = anchor.attr("id");
  const label = visibleHtmlText(anchor).trim();
  const previous = builder.blocks.at(-1);
  const continued =
    previous?.type === "paragraph" && previous.note !== undefined
      ? previous.note
      : undefined;
  const note =
    noteId !== undefined && label.length > 0
      ? { type: "footnote" as const, label, noteId }
      : continued;
  if (note === undefined) {
    pushParagraph(builder, { inlines, plainText });
    return;
  }
  // The entry keys its first block by the anchor the body's reference
  // names; it still takes its place in the sequence, so later anchors stay.
  const sequenced = nextAnchor(builder, "p");
  const firstOfNote = note !== continued;
  pushParagraph(builder, {
    anchorId: firstOfNote && noteId !== undefined ? noteId : sequenced,
    note,
    inlines,
    plainText,
  });
};

/**
 * One note of the Court's own HTML (`<p class="C42FootnoteLangue"><a
 * href="#Footref*" name="Footnote*">*</a> Language of the case: …`): keyed
 * by the name its call points at, its mark as the label, read as a
 * `coj-note` entry is. A note without that anchor stays a plain paragraph.
 */
const pushCourtFootnote = (
  builder: BlockBuilder,
  $el: cheerio.Cheerio<AnyNode>,
  inlines: Inline[],
): void => {
  const plainText = inlinesToPlainText(inlines);
  const anchor = $el.find("a[name]").first();
  const noteId = anchor.attr("name") ?? "";
  const label = visibleHtmlText(anchor).trim();
  if (!COURT_NOTE_CALL.test(`#${noteId}`) || label.length === 0) {
    pushParagraph(builder, { inlines, plainText });
    return;
  }
  // Keyed by the call's target; the entry still takes its sequence place.
  nextAnchor(builder, "p");
  pushParagraph(builder, {
    anchorId: noteId,
    note: { type: "footnote", label, noteId },
    inlines,
    plainText,
  });
};

// ── The oldest layout ──────────────────────────────────────

/**
 * The zone each section of the oldest layout opens, by the anchor code
 * in front of its heading: `I1`, `I2`… the parties and the subject, `MO`
 * the grounds, `CO` the costs, `VS` the recitals that close the oldest
 * judgments' grounds, `DI` the operative part. A code outside the set
 * leaves the zone as it was, so an unknown section cannot reclassify the
 * one before it.
 */
const sectionAnchorZone = (node: AnyNode): Zone | undefined => {
  const code =
    isTag(node) && node.tagName === "a" ? node.attribs["name"] : undefined;
  if (code === undefined) {
    return undefined;
  }
  if (/^I\d+$/u.test(code)) {
    return "header";
  }
  switch (code) {
    case "MO":
    case "CO":
    case "VS":
      return "body";
    case "DI":
      return "operative";
    default:
      return undefined;
  }
};

/**
 * The contents line the oldest layout opens with: links to its own
 * section anchors, separated by breaks. It is the publisher's navigation,
 * not the Court's text, and every entry repeats a section heading below.
 */
const isContentsLine = (
  $: cheerio.CheerioAPI,
  $el: cheerio.Cheerio<AnyNode>,
): boolean => {
  const nodes = $el.contents().toArray();
  const links = nodes.filter(
    (node) =>
      isTag(node) &&
      node.tagName === "a" &&
      ($(node).attr("href") ?? "").startsWith("#"),
  );
  return (
    links.length > 0 &&
    nodes.every(
      (node) =>
        links.includes(node) ||
        (isTag(node) && node.tagName === "br") ||
        (isText(node) && node.data.trim() === ""),
    )
  );
};

/**
 * A page of the printed Reports, which the oldest judgments carry as a
 * paragraph of its own (`P . 255`, `S . 222`): an abbreviation of up to
 * four letters, a full stop, a page number, nothing else.
 */
const REPORT_PAGE_MARKER = /^\p{L}{1,4}\s*\.\s*(?<page>\d{1,4})$/u;

/**
 * The paragraph number the oldest layout prints at the start of the
 * text: `37 It follows`, `1. Dne`, `20. 2003. június 26-án`, or, as the
 * 1970s typesetting has it, glued to the first word (`1BY ORDER OF`). The
 * text after it must open with a word, a figure, a quotation mark or a
 * bracket: `1 . MUST` is an item of a question quoted inside a paragraph,
 * never the Court's numbering.
 */
const PRINTED_PARAGRAPH_NUMBER =
  /^(?<number>\d{1,4})(?:(?<dot>\.)?\s+(?=[\p{L}\p{N}\p{Pi}\p{Ps}"'])|(?=\p{Lu}))/u;

/**
 * A paragraph that opens with a day of the month rather than a number:
 * the text after the figure is a month and a year (`1 May 2000`, `3 mai
 * 1999`, `12. März 1987`). Read as the text after the figure, so it holds
 * in every language that writes the day first.
 */
const MONTH_AND_YEAR = /^\p{L}{3,}\.?\s+\d{4}(?!\d)/u;

/** Highest day of a month; a larger figure is never a date. */
const DAYS_IN_MONTH_MAX = 31;

/**
 * Settle which printed numbers are the Court's paragraph numbering.
 *
 * The numbering runs 1, 2, 3… and every number is taken from the
 * candidates that continue it, so the choice can look ahead:
 *
 * - a candidate whose run continues further is preferred, so a stray
 *   number that the rest of the sequence does not follow is passed over;
 * - among those, one that does not open a date (`1 May 2000`);
 * - then one written the way the Court writes its numbers in this
 *   document (`2 Text` or `2. Text`), read off the numbers that only one
 *   paragraph carries: a quoted list (`2. Second alternative.`) is
 *   numbered the other way.
 *
 * Where that still leaves more than one, no paragraph takes the number:
 * a quoted item and the Court's paragraph look alike, and naming the
 * wrong one would cite text the Court never numbered. The run goes on
 * from the earliest of them.
 */
const settlePrintedNumbers = (
  candidates: readonly PrintedNumberCandidate[],
): ReadonlyMap<number, number> => {
  // How far the numbering runs from each candidate, read backwards: one
  // more than the longest run of the next number among those after it.
  const runFrom = new Map<number, number>();
  const reached: ReachedCandidate[] = [];
  for (const candidate of candidates.toReversed()) {
    const reach = 1 + (runFrom.get(candidate.number + 1) ?? 0);
    reached.push({ candidate, reach });
    runFrom.set(
      candidate.number,
      Math.max(runFrom.get(candidate.number) ?? 0, reach),
    );
  }
  const byNumber = Map.groupBy(
    reached.toReversed(),
    ({ candidate }) => candidate.number,
  );

  const courtMarker = courtMarkerOf(byNumber.values());

  const numbers = new Map<number, number>();
  let after = -1;
  for (let expected = 1; ; expected += 1) {
    const entries = byNumber.get(expected);
    const open = entries === undefined ? [] : candidatesAfter(entries, after);
    if (open.length === 0) {
      return numbers;
    }
    const pool = preferredCandidates({ courtMarker, open });
    const [chosen, ...alike] = pool;
    if (chosen !== undefined && alike.length === 0) {
      numbers.set(chosen.index, expected);
      after = chosen.index;
    } else {
      after = Infinity;
      for (const candidate of pool) {
        after = Math.min(after, candidate.index);
      }
    }
  }
};

type ReachedCandidate = { candidate: PrintedNumberCandidate; reach: number };

const candidatesAfter = (
  entries: readonly ReachedCandidate[],
  after: number,
): ReachedCandidate[] =>
  entries.filter(({ candidate }) => candidate.index > after);

/**
 * How the Court writes its numbers in this document: the marker most of
 * the numbers only one paragraph carries are written with, if one is.
 */
const courtMarkerOf = (
  groups: Iterable<readonly ReachedCandidate[]>,
): PrintedNumberCandidate["marker"] | undefined => {
  const lone = [...groups].flatMap(([only, ...others]) =>
    only !== undefined && others.length === 0 && !only.candidate.dated
      ? [only.candidate.marker]
      : [],
  );
  const dotted = lone.filter((marker) => marker === "dotted").length;
  const bare = lone.length - dotted;
  if (dotted === bare) {
    return undefined;
  }
  return dotted > bare ? "dotted" : "bare";
};

const preferring = <T>(pool: T[], test: (item: T) => boolean): T[] => {
  const preferred = pool.filter(test);
  return preferred.length > 0 ? preferred : pool;
};

/** The candidates for one number left once every preference is applied. */
const preferredCandidates = ({
  courtMarker,
  open,
}: {
  courtMarker: PrintedNumberCandidate["marker"] | undefined;
  open: readonly ReachedCandidate[];
}): PrintedNumberCandidate[] => {
  let longest = -Infinity;
  for (const entry of open) {
    longest = Math.max(longest, entry.reach);
  }
  return preferring(
    preferring(
      open
        .filter((entry) => entry.reach === longest)
        .map(({ candidate }) => candidate),
      (candidate) => !candidate.dated,
    ),
    (candidate) => candidate.marker === courtMarker,
  );
};

/**
 * Longest sub-heading of the oldest layout. Its headings are a line of a
 * few words; a line that long without closing punctuation is a quotation
 * broken across paragraphs.
 */
const LEGACY_HEADING_MAX_LENGTH = 160;

/**
 * How a sentence, a clause or a quoted list item ends. The Court sets its
 * sub-headings as bare phrases, so a line ending in none of these is one.
 */
const SENTENCE_END = /[.,;:?!…"'”“»«’‘)\]]$/u;

/** A sub-heading opens with a word or a bracketed marker, never a quote or a dash. */
const HEADING_START = /^(?:\(\p{L}{1,3}\)\s*)?\p{L}/u;

/**
 * Depth of a sub-heading below the level-1 sections: a bracketed or
 * lower-case marker (`(a)`, `b)`) sits one level deeper than an unmarked
 * or capital-marked heading.
 */
const legacyHeadingLevel = (text: string): HeadingLevel =>
  /^(?:\(\p{L}{1,3}\)|\p{Ll}{1,3}\))\s/u.test(text) ? 3 : 2;

/** A bare phrase: opens on a word and ends as no sentence or clause does. */
const isBarePhrase = (text: string): boolean =>
  HEADING_START.test(text) && !SENTENCE_END.test(text);

const isLegacyHeading = (text: string): boolean =>
  text.length <= LEGACY_HEADING_MAX_LENGTH && isBarePhrase(text);

/**
 * One bare paragraph of the oldest layout.
 *
 * Its structure is all in the text, so it is read off the text: a report
 * page marker becomes a page anchor on the next block, a printed number
 * that continues the Court's numbering becomes the paragraph's number,
 * and a bare phrase between the numbered paragraphs becomes a heading.
 * Only the grounds and the costs are numbered or sub-headed, so the
 * parties and the operative part keep their lines as they are. A number
 * is taken only where the whole sequence settles it as the Court's
 * (`settlePrintedNumbers`), so a date, an amount or a quoted list item
 * that happens to open a paragraph is never read as one.
 */
const visitLegacyParagraph = (
  builder: BlockBuilder,
  walked: readonly Inline[],
  index: number,
): void => {
  const line = normalizeInlineLine(walked);
  const page = REPORT_PAGE_MARKER.exec(line.plainText)?.groups?.["page"];
  if (page !== undefined) {
    builder.pendingPage = page;
    return;
  }

  if (builder.zone !== "body") {
    pushParagraph(builder, {
      ...roleOf(builder.zone),
      inlines: line.inlines,
      plainText: line.plainText,
    });
    return;
  }

  const { match, line: body } = stripInlineLinePrefix(
    line,
    PRINTED_PARAGRAPH_NUMBER,
  );
  const printed = parseIntegerToken(match?.groups?.["number"], {
    sign: "unsigned",
  });
  const { printedNumbers } = builder;
  if (
    Result.isOk(printed) &&
    body.plainText !== "" &&
    printedNumbers.type === "survey"
  ) {
    printedNumbers.candidates.push({
      index,
      number: printed.value,
      // parser-output-unchanged: the absent-object case takes the same branch as before; only its spelling changed.
      marker: match?.groups?.["dot"] !== undefined ? "dotted" : "bare",
      dated:
        printed.value <= DAYS_IN_MONTH_MAX &&
        MONTH_AND_YEAR.test(body.plainText),
    });
  }
  const number =
    printedNumbers.type === "settled"
      ? printedNumbers.numbers.get(index)
      : undefined;
  if (number !== undefined) {
    pushParagraph(builder, {
      number,
      anchorId: `point${number}`,
      inlines: body.inlines,
      plainText: body.plainText,
    });
    return;
  }

  if (isLegacyHeading(line.plainText)) {
    pushHeading(builder, {
      level: legacyHeadingLevel(line.plainText),
      role: "section-heading",
      inlines: line.inlines,
      plainText: line.plainText,
    });
    return;
  }

  pushParagraph(builder, { inlines: line.inlines, plainText: line.plainText });
};

// ── The operative part ─────────────────────────────────────

/**
 * Whether a table's first row has an empty marker cell around a single
 * passage: the shape of the sentence introducing the ruling ("On those
 * grounds, the Court hereby rules:"), where a numbered or bulleted row
 * carries its marker.
 */
const opensWithUnmarkedRow = (
  $: cheerio.CheerioAPI,
  $table: cheerio.Cheerio<AnyNode>,
): boolean => {
  const [marker, content] = ownTableRows($table)
    .first()
    .children("td, th")
    .toArray();
  return (
    marker !== undefined &&
    content !== undefined &&
    textOf($(marker)) === "" &&
    $(content).find("table").length === 0
  );
};

/**
 * The older layout sets its sub-headings in the numbered-paragraph table, a
 * marker beside the title, exactly as it sets a quoted list item or a quoted
 * statute's own headings. The caller passes only a row the document's table of
 * contents proves (`contentsHeadingsOf`); where that row built one paragraph,
 * the paragraph is the heading.
 */
const promoteListedHeading = (
  builder: BlockBuilder,
  before: number,
  level: HeadingLevel,
): void => {
  const block = builder.blocks[before];
  if (
    builder.blocks.length !== before + 1 ||
    block?.type !== "paragraph" ||
    block.number !== undefined
  ) {
    return;
  }
  builder.blocks[before] = {
    id: block.id,
    anchorId: block.anchorId,
    type: "heading",
    level,
    role: "section-heading",
    inlines: block.inlines,
    plainText: block.plainText,
  };
};

/**
 * Turn the sentence introducing the operative part into its heading.
 *
 * The operative part has no heading of its own in this markup, so every
 * outline nested the ruling under whichever heading the reasoning ended
 * on ("Costs"). The sentence is the Court's own and is there in every
 * language, so it is the heading, rather than a label this parser would
 * have to supply in 24 languages.
 */
const promoteToHeading = (builder: BlockBuilder, index: number): void => {
  const block = builder.blocks[index];
  if (block?.type !== "paragraph" || block.number !== undefined) {
    return;
  }
  builder.blocks[index] = {
    id: block.id,
    anchorId: block.anchorId,
    type: "heading",
    level: 1,
    role: "section-heading",
    inlines: block.inlines,
    plainText: block.plainText,
  };
};

/**
 * The most lines the sentence introducing the ruling is set on: `On those
 * grounds,` / `THE COURT,` / `in answer to the questions …, hereby rules:`.
 */
const MAX_FORMULA_LINES = 4;

/** Longer than this, a line is a ruling, not part of the formula. */
const MAX_FORMULA_LINE_LENGTH = 400;

/** `1.`, `2)`, `I.`, `(a)`, `–`: the marker a ruling item opens with. */
const RULING_ITEM_START =
  /^(?:\(?\d{1,3}[.)]|\(?[IVXLC]{1,6}[.)]|\(\p{L}{1,3}\)|[-–—•])\s/u;

/** Every language closes the formula with a colon (`hereby rules:`, `dit pour droit :`). */
const ENDS_FORMULA = /:\s*$/u;

const isFormulaLine = (block: Block | undefined): boolean =>
  block?.type === "paragraph" &&
  block.role === "holding" &&
  block.number === undefined &&
  block.plainText.length <= MAX_FORMULA_LINE_LENGTH &&
  !RULING_ITEM_START.test(block.plainText);

/**
 * Take the role of the ruling off the sentence that introduces it.
 *
 * Where the sentence is one paragraph it is the operative part's heading
 * (`promoteToHeading`). Where the Court sets it on several lines (the
 * unmarked opening row of a General Court judgment, the bare paragraphs of
 * the oldest layout), only its first line, if any, is the heading, and the
 * rest reached the operative part as rulings: `THE GENERAL COURT (Sixth
 * Chamber)`, `hereby:`. Those lines run from the start of the operative
 * part to the first that ends in a colon, which is how the sentence ends in
 * every language; a numbered or marked line is a ruling and ends the
 * search. A heading that already ends in a colon holds the whole sentence,
 * so what follows it is the ruling, numbered or not.
 */
const unmarkOperativeFormula = (blocks: Block[]): Block[] => {
  for (const [start, block] of blocks.entries()) {
    const previous = blocks[start - 1];
    const opensRuling =
      block.type === "paragraph" &&
      block.role === "holding" &&
      !(previous?.type === "paragraph" && previous.role === "holding");
    if (
      !opensRuling ||
      (previous?.type === "heading" && ENDS_FORMULA.test(previous.plainText))
    ) {
      continue;
    }
    const lines = blocks.slice(start, start + MAX_FORMULA_LINES);
    const end = lines.findIndex(
      (line) => !isFormulaLine(line) || ENDS_FORMULA.test(line.plainText),
    );
    const last = lines[end];
    if (end === -1 || !isFormulaLine(last)) {
      continue;
    }
    for (const [offset, line] of lines.slice(0, end + 1).entries()) {
      if (line.type === "paragraph") {
        const { role: _role, ...unmarked } = line;
        blocks[start + offset] = unmarked;
      }
    }
  }
  return blocks;
};

/**
 * Length in letters and digits. Punctuation is excluded so the
 * brackets a court leaves around a footnote reference cannot tip a
 * heading over the "fully emphasized" line.
 */
const dense = (text: string): number =>
  text.replace(/[^\p{L}\p{N}]/gu, "").length;

/**
 * A copy of the paragraph without its footnote references. They sit
 * outside the emphasis spans, so a heading that carries one would
 * otherwise read as only partly emphasized.
 */
const withoutNotes = (
  $el: cheerio.Cheerio<AnyNode>,
): cheerio.Cheerio<AnyNode> => {
  const clone = $el.clone();
  clone.find(sel(CLASS.note)).remove();
  return clone;
};

/**
 * Outline depth of a section heading the source does not classify.
 *
 * Opinions carry no heading class at all, and judgments express their
 * deepest level the same way: a `coj-normal` paragraph carrying a
 * section marker followed by an emphasized title (bold at the top
 * levels, italic at the deepest ones). Both signals are required.
 * Party names in the header are emphasized too, but hold no marker;
 * body prose is not emphasized.
 *
 * Reading the marker from its span rather than from the text keeps
 * this working across translations that punctuate differently: Finnish
 * writes `I Johdanto` where English writes `I. Introduction`.
 */
const sectionHeadingLevel = (
  $el: cheerio.Cheerio<AnyNode>,
  classes: readonly string[],
): HeadingLevel | undefined => {
  if (!classes.includes(CLASS.normal)) {
    return undefined;
  }

  const $body = withoutNotes($el);
  const text = textOf($body);
  const total = dense(text);
  const $first = $body.find(`${sel(CLASS.bold)}, ${sel(CLASS.italic)}`).first();
  if (total === 0 || $first.length === 0) {
    return undefined;
  }

  // The marker is whatever precedes the emphasized title. Where the
  // Court sets the marker itself (`I.` in its own bold span) that is
  // the first emphasis span; where it does not (`I – ` before a bold
  // title, or a bare dash before an italic one) it is the plain text
  // in front of that span.
  const title = textOf($first);
  const cut = text.indexOf(title);
  const lead = cut > 0 ? text.slice(0, cut).trim() : "";
  const marker = lead === "" ? title : lead;

  const titleLength = total - dense(marker);
  if (titleLength <= 0) {
    return undefined;
  }

  // Everything after the marker must be emphasized. That is what
  // separates a heading from body prose, and from a party name, which
  // is emphasized but carries no marker.
  const emphasized = Math.max(
    dense(visibleHtmlText($body.find(sel(CLASS.bold)))),
    dense(visibleHtmlText($body.find(sel(CLASS.italic)))),
  );
  if (emphasized < titleLength) {
    return undefined;
  }

  return markerLevel(marker);
};

/**
 * Depth of a section marker. Only the Roman numerals stay Latin across
 * translations; the alphabetic markers are localized, so Greek runs
 * `Α. Β. Γ. Δ. Ε. ΣΤ.` (its sixth marker is two letters). Matching
 * Romans on `I`, `V` and `X` alone rather than on the full Roman
 * alphabet keeps `C.` and `D.` on level 2 where they belong: judicial
 * outlines never run to a hundred sections, so those characters are
 * always letters here. Formex draws the same tree one level deeper
 * than the AST's three levels, so its levels 3 and below land on 3.
 */
const markerLevel = (marker: string): HeadingLevel | undefined => {
  const token = marker
    .replace(/^[(\s]+/u, "")
    .replace(/(?<![\s.)\u2013\u2014-])[\s.)\u2013\u2014-]+$/u, "");

  // A bare dash is the Court's deepest marker: it carries no ordinal.
  if (token === "") {
    return /[\u2013\u2014-]/u.test(marker) ? 3 : undefined;
  }

  // Below the letter level the Court switches to brackets and to lower
  // case (`a)`, `(1)`), which is how `A.` and `a)` stay distinguishable
  // in scripts where they are otherwise the same character class.
  const isDeep = /[()]/u.test(marker);

  if (!isDeep && /^[IVX]+$/u.test(token)) {
    return 1;
  }
  if (!isDeep && /^\p{Lu}{1,3}$/u.test(token)) {
    return 2;
  }
  return /^(?:\p{L}{1,3}|\d{1,3})$/u.test(token) ? 3 : undefined;
};

// ── Two-column rows ────────────────────────────────────────

/**
 * Cellar expresses every indented construct — numbered paragraphs,
 * quoted legislation, bullet lists, operative-part items — as a
 * single-row table whose first cell holds the marker and whose second
 * cell holds the content. Rows nest, so quotes inside a numbered
 * paragraph recurse through here.
 */
const visitTable = (
  $: cheerio.CheerioAPI,
  builder: BlockBuilder,
  $table: cheerio.Cheerio<AnyNode>,
): void => {
  $table.children("caption").each((_, caption) => {
    const inlines = walkEcjInlines($, $(caption));
    const plainText = inlinesToPlainText(inlines);
    if (plainText) {
      pushParagraph(builder, { ...roleOf(builder.zone), inlines, plainText });
    }
  });
  // A spec-compliant tree builder gives every row an explicit section
  // parent, but that parent is `<tbody>` only for rows the source left
  // unsectioned: rows the source put in `<thead>` or `<tfoot>` stay
  // there, as siblings of `<tbody>` rather than inside it. Reading
  // `<tbody>` alone therefore drops a sectioned row whole — the column
  // labels of a quoted tariff table, or the note under it — which is the
  // one failure rule 10 does not allow, and which the cell selector
  // below cannot catch because the row never reaches it.
  ownTableRows($table).each((_, tr) => {
    // `th` counts as a cell. A decision quoting a tariff or rate
    // table carries that table's column labels in a header row, and
    // a row selected as `td` alone yields no cells at all — so the
    // row would be dropped whole rather than shaped wrong.
    const cells = $(tr).children("td, th").toArray();
    const [markerCell, contentCell, ...extraCells] = cells;
    if (!markerCell) {
      return;
    }
    if (!contentCell) {
      visitCell($, builder, $(markerCell), undefined);
      return;
    }

    const $marker = $(markerCell).find(sel(CLASS.count)).first();
    const pointNumber = builder.pointsAreNumbering
      ? POINT_ID.exec($marker.attr("id") ?? "")?.groups?.["number"]
      : undefined;

    if (pointNumber === undefined) {
      if (textOf($(contentCell)) === "") {
        visitCell($, builder, $(markerCell), undefined);
      } else {
        // Unanchored markers ("–", "(22)", "1.") belong to the text: they
        // number a quoted recital or an operative-part item.
        const marker = textOf($(markerCell));
        const before = builder.blocks.length;
        const listedLevel = builder.contentsHeadings.get(tr);
        if (listedLevel !== undefined && builder.zone === "header") {
          builder.zone = "body";
        }
        visitCell($, builder, $(contentCell), { marker });
        if (listedLevel !== undefined && builder.zone === "body") {
          promoteListedHeading(builder, before, listedLevel);
        }
      }
    } else {
      builder.zone = builder.zone === "header" ? "body" : builder.zone;
      visitCell($, builder, $(contentCell), {
        number: parseIntegerToken(pointNumber).unwrapOr(0),
      });
    }

    // The marker/content pair is the converter's shape for a numbered
    // paragraph, not a bound on the row: a quoted table has a column
    // per tariff heading, description and rate, and the pair alone
    // would silently keep the first two of them. Anything past the
    // pair still contributes its text, in document order.
    for (const cell of extraCells) {
      visitCell($, builder, $(cell), undefined);
    }
  });
};

type CellContext =
  | { number: number; marker?: undefined }
  | { marker: string; number?: undefined }
  | undefined;

/**
 * Cellar's inline vocabulary inside a cell. Anything outside it opens a
 * block of its own, so each `<p class="coj-normal">` of a quoted passage
 * stays a separate paragraph and an unrecognised element keeps the
 * paragraph it used to get. `<br>` is inline too, but it is empty and
 * is handled before this set: see `visitCell`.
 */
const INLINE_TAGS = new Set([
  "a",
  "b",
  "em",
  "i",
  "img",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "u",
]);

/**
 * Drop the breaks and blank text at a run's edges. A break separates two
 * lines, so one with nothing on the far side of it opens or closes the
 * paragraph on an empty line — the whitespace `collapseWhitespace` trims,
 * written as a tag. The blank text goes with it: `A <br> ` puts an
 * indentation gap on each side of the break, and stopping the walk at
 * that gap would leave the break it surrounds. Nothing readable is lost;
 * neither node carries a word.
 */
const trimEdgeTrivia = (inlines: Inline[]): Inline[] => {
  const isTrivia = (node: Inline | undefined): boolean =>
    node?.type === "line-break" ||
    (node?.type === "text" && node.text.trim() === "");

  while (isTrivia(inlines[0])) {
    inlines.shift();
  }
  while (isTrivia(inlines.at(-1))) {
    inlines.pop();
  }
  return inlines;
};

const visitCell = (
  $: cheerio.CheerioAPI,
  builder: BlockBuilder,
  $cell: cheerio.Cheerio<AnyNode>,
  context: CellContext,
): void => {
  const before = builder.blocks.length;
  const signature = isSignature($, $cell);

  // A cell mixes its own text with elements: Cellar writes a quoted
  // entry as loose text around the spans that emphasize part of it.
  // Walking `children()` alone reaches the elements and never the text
  // between them, so that text was dropped whenever any element child
  // produced a block — the one failure rule 10 does not allow. Collect
  // the loose run instead and close it whenever a block child starts.

  // The walker marks everything inside an `anon-block` element, but its
  // walk starts at the node it is given: a cell (or a row) carrying the
  // class itself is above every walk this function starts, so the state
  // has to be read from the cell's ancestry and seeded into each of
  // them. Loose text is the cell's content like the elements beside it
  // and carries the same flag.
  const anonymized = $cell.closest(`.${ANONYMIZED_CLASS}`).length > 0;
  const inlineOptions = { ...ECJ_INLINE_OPTIONS, anonymized };

  let run: Inline[] = [];
  const flushRun = (): void => {
    const inlines = collapseWhitespace(trimEdgeTrivia(run));
    run = [];
    const plainText = inlinesToPlainText(inlines);
    if (!plainText) {
      return;
    }
    pushParagraph(builder, {
      ...roleOf(builder.zone, signature),
      inlines,
      plainText,
    });
  };

  $cell.contents().each((_, child) => {
    if (isText(child)) {
      appendTextInline(run, child.data, anonymized);
      return;
    }

    if (!isTag(child)) {
      return;
    }

    const $child = $(child);
    const tag = child.tagName.toLowerCase();

    if (tag === "table") {
      flushRun();
      visitTable($, builder, $child);
      return;
    }

    if (tag === "div") {
      flushRun();
      visitCell($, builder, $child, undefined);
      return;
    }

    // `walkInlines` reads a node's contents, and an empty element
    // carries its meaning in the tag instead, so handing it a `<br>`
    // yields nothing and welds the lines around the break together.
    // Emit the break the walker emits for a `<br>` nested in a span,
    // which keeps `A<br>B` two lines wherever the break sits.
    if (tag === "br") {
      run.push({ type: "line-break" });
      return;
    }

    // Untrimmed: the run's edges are trimmed once, in `flushRun`, so a
    // span's own leading space still separates it from the text before.
    if (INLINE_TAGS.has(tag)) {
      pushEach(run, walkInlines($, $child, inlineOptions));
      return;
    }

    flushRun();

    // As in `visitChild`: anything else still contributes its text.
    const inlines = walkEcjInlines($, $child, inlineOptions);
    const plainText = inlinesToPlainText(inlines);
    if (!plainText) {
      return;
    }

    pushParagraph(builder, {
      ...roleOf(builder.zone, signature),
      inlines,
      plainText,
    });
  });

  flushRun();

  const first = builder.blocks[before];
  if (!first || first.type !== "paragraph") {
    return;
  }

  if (context?.number !== undefined) {
    first.number = context.number;
    first.anchorId = `point${context.number}`;
    for (const [offset, block] of builder.blocks.slice(before + 1).entries()) {
      block.anchorId = `point${context.number}-${offset + 2}`;
    }
    return;
  }

  if (context?.marker) {
    prefixParagraph(first, `${context.marker} `);
  }
};

/** Re-attach an unanchored row marker to the text it numbers. */
const prefixParagraph = (block: ParagraphBlock, prefix: string): void => {
  block.inlines = [{ type: "text", text: prefix }, ...block.inlines];
  block.plainText = inlinesToPlainText(block.inlines);
};

const isSignature = (
  $: cheerio.CheerioAPI,
  $cell: cheerio.Cheerio<AnyNode>,
): boolean =>
  $cell
    .find("*")
    .addBack()
    .toArray()
    .some((el) =>
      classListOf($(el)).some(
        (name) =>
          name.startsWith(SIGNATURE_CLASS_PREFIX) ||
          name.toLowerCase().startsWith("c77signat"),
      ),
    );
