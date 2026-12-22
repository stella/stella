import { Result, TaggedError } from "better-result";

import { htmlToMarkdown } from "@stll/chat/html-to-markdown";
/**
 * Main-content extraction for a fetched web page: which part of the document
 * is the text a reader came for, as Markdown, plus what the page says about
 * itself. Pure and deterministic: the same HTML and URL give the same result.
 *
 * Bun's HTMLRewriter streams one pass and cannot weigh a parent by what its
 * children turn out to hold, so this works on the parse5 tree from
 * `@stll/html`. Boilerplate (navigation, banners, cookie notices, related
 * links) is dropped first; the remaining paragraphs score their parent fully
 * and their grandparent by half; the best container, discounted by how much of
 * its text is link text, wins, together with siblings that hold text of the
 * same kind. Legal texts depend on tables, ordered and nested lists, headings,
 * block quotes and footnotes, so those survive into the Markdown.
 *
 * Every walk is linear in the document: what an element holds is measured
 * once, bottom-up, and reused.
 */
import { pushEach } from "@stll/collections";
import {
  HtmlAllocationBudgetExceeded,
  loadWithAllocationBudget,
} from "@stll/html/bounded";
import { isTag, isText } from "@stll/html/nodes";
import type { AnyNode, Element } from "@stll/html/nodes";

import {
  isJsonLdType,
  readPageMetadata,
} from "@/api/lib/web-search/page-reader/page-metadata";
import type { PageMetadata } from "@/api/lib/web-search/page-reader/page-metadata";

/** Bounds the DOM one page may build; a page past it is refused as too large. */
const MAX_DOM_ALLOCATIONS = 3_000_000;
/**
 * Deepest element nesting read. Chromium's HTML parser stops nesting elements
 * at 512 levels, so no page a browser shows is deeper. The walks below that
 * recurse per level (analysis, serialization, Markdown conversion) take a few
 * stack frames per level, so this keeps them far inside the stack.
 */
const MAX_DOM_DEPTH = 512;
/**
 * HTML parsed per page once script and style text is set aside. Parsing and
 * measuring take about 100 ms of CPU per MiB of text-dense HTML, all of it on
 * the request's thread, so this keeps a page near 50 ms; it still holds far
 * more text than a read returns. Past it the rest of the document is left
 * unread and the result is marked truncated. Other markup that is not text
 * (a JSON-LD block, inline SVG) still counts, so a page that puts a very
 * large one before its body reads less of the body.
 */
const MAX_HTML_CHARS = 512 * 1024;
/**
 * Script and style openers read per page. Each element costs a callback from
 * the native rewriter, which tokenizes a whole fetched page in about 20 ms; a
 * page past this holds thousands of them and is refused as too complex before
 * the rewriter runs.
 */
const MAX_RAW_TEXT_ELEMENTS = 5000;
/**
 * The tokenizer opens a script or style element only at one of these, in any
 * ASCII case, so their count bounds the rewriter's callbacks. An opener in
 * text, a comment or an attribute counts too: the budget errs toward refusing.
 */
const RAW_TEXT_OPENER = /<[Ss](?:[Cc][Rr][Ii][Pp][Tt]|[Tt][Yy][Ll][Ee])/gu;

/** Below this much extracted text the fallbacks are tried. */
const MIN_CONTENT_CHARS = 250;
/** A semantic `main`/`article` container is preferred once it holds this much. */
const MIN_SEMANTIC_CHARS = 500;
/** A paragraph shorter than this scores nothing. */
const MIN_PARAGRAPH_CHARS = 25;
/**
 * A CJK, kana or Hangul character carries about as much text as three Latin
 * letters, so each counts three towards every length threshold here.
 */
const WIDE_CHAR_WEIGHT = 3;

/**
 * The scored container and its siblings stand for a semantic container when
 * they hold this share of its text: the rest is the container's own furniture
 * (title block, date line, share buttons).
 */
const SEMANTIC_COVERAGE = 0.6;

const CLASS_WEIGHT = 25;
const LINK_DENSITY_SIBLING_MAX = 0.25;
const SIBLING_PARAGRAPH_MIN_CHARS = 80;
/** A note reference is a short marker: `1`, `[2]`, `(a)`, `*`. */
const NOTE_REFERENCE_MAX_CHARS = 6;

export const MAIN_CONTENT_SOURCE = {
  semanticContainer: "semantic-container",
  scoredContainer: "scored-container",
  structuredData: "structured-data",
  description: "description",
} as const;

type MainContentSource =
  (typeof MAIN_CONTENT_SOURCE)[keyof typeof MAIN_CONTENT_SOURCE];

export type MainContentExtraction =
  | {
      type: "content";
      markdown: string;
      /** The page holds more text than `markdown`. */
      truncated: boolean;
      source: MainContentSource;
      metadata: PageMetadata;
    }
  | { type: "requires_browser"; metadata: PageMetadata }
  | { type: "too_complex" }
  | { type: "unparseable"; error: HtmlReadFailed };

/** Elements whose content is never page text. */
const DROPPED_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "noscript",
  "svg",
  "math",
  "template",
  "iframe",
  "object",
  "embed",
  "canvas",
  "video",
  "audio",
  "picture",
  "img",
  "button",
  "input",
  "select",
  "textarea",
  "option",
  "label",
  "nav",
  "header",
  "footer",
  "aside",
  "dialog",
  "menu",
]);

/** Page furniture tags kept when they carry footnotes or endnotes. */
const FOOTNOTE_HOST_TAGS: ReadonlySet<string> = new Set(["aside", "footer"]);

const DROPPED_ROLES: ReadonlySet<string> = new Set([
  "navigation",
  "banner",
  "complementary",
  "contentinfo",
  "dialog",
  "alertdialog",
  "menu",
  "menubar",
  "search",
  "toolbar",
]);

const FOOTNOTE_ROLES: ReadonlySet<string> = new Set([
  "doc-footnote",
  "doc-endnotes",
  "doc-endnote",
]);

const FOOTNOTE_EPUB_TYPES: ReadonlySet<string> = new Set([
  "footnote",
  "footnotes",
  "endnote",
  "endnotes",
  "rearnote",
  "rearnotes",
]);

/** Tables marked as presentation lay out the page rather than hold data. */
const LAYOUT_TABLE_ROLES: ReadonlySet<string> = new Set([
  "presentation",
  "none",
]);

const NEGATIVE_TOKEN =
  /^(?:comments?|commentlist|cookies?|consent|gdpr|banners?|sidebars?|footers?|navs?|navbar|navigation|menus?|breadcrumbs?|related|share|sharing|social|promo|promos|promotion|subscribe|subscription|newsletter|paywall|ads?|advert|adverts|advertisement|sponsored|sponsor|popup|modal|overlay|outbrain|taboola|masthead|toolbar|pagination|pager|tags?|byline|author|skip|gallery|carousel|slideshow|slider|lightbox|credits?|captions?|photos?)$/u;
/**
 * Furniture words a content word next to them does not redeem:
 * `related-posts` and `share-content` are still furniture.
 */
const FURNITURE_TOKEN =
  /^(?:related|share|sharing|social|cookies?|consent|gdpr|breadcrumbs?|newsletter|popup|modal|outbrain|taboola)$/u;
const POSITIVE_TOKEN =
  /^(?:articles?|body|content|contents|entry|main|posts?|text|story|prose|judgment|judgement|decision|statute|law)$/u;
/**
 * Class and id words of note containers. Markup names its classes in English
 * whatever the page's language; notes a page links to are found by those
 * links instead (`noteBlocks`).
 */
const FOOTNOTE_TOKEN =
  /^(?:footnotes?|endnotes?|fn|fns|notes?|reflist|references)$/u;
/** The text of a link to a note: a number, a letter or a mark, maybe bracketed. */
const NOTE_REFERENCE_TEXT = /^[[(]?[\p{L}\p{N}*†‡§]{1,4}[\])]?$/u;

/** Commas and semicolons, Latin, fullwidth, ideographic and Arabic. */
const CLAUSE_PUNCTUATION: ReadonlySet<number> = new Set([
  0x2c, // ,
  0x3b, // ;
  0xff_0c, // ，
  0xff_1b, // ；
  0x30_01, // 、
  0x06_0c, // ،
  0x06_1b, // ؛
]);

/** Sentence ends, Latin, fullwidth, ideographic, Arabic, Urdu and Devanagari. */
const SENTENCE_ENDS: ReadonlySet<string> = new Set([
  ".",
  "!",
  "?",
  "。",
  "．",
  "！",
  "？",
  "؟",
  "۔",
  "।",
  "॥",
]);

const HEADING_TAGS: ReadonlySet<string> = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

/** Text-bearing blocks whose length scores the containers above them. */
const SCORED_TAGS: ReadonlySet<string> = new Set([
  "p",
  "li",
  "td",
  "pre",
  "blockquote",
  "dd",
  ...HEADING_TAGS,
]);

/** Tags Markdown keeps as blocks. */
const MARKDOWN_BLOCK_TAGS: ReadonlySet<string> = new Set([
  "p",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "table",
  "hr",
  ...HEADING_TAGS,
]);

/** Every tag that starts a block, whether Markdown keeps it or not. */
const BLOCK_TAGS: ReadonlySet<string> = new Set([
  ...MARKDOWN_BLOCK_TAGS,
  "address",
  "article",
  "center",
  "details",
  "div",
  "dl",
  "dt",
  "dd",
  "fieldset",
  "figcaption",
  "figure",
  "form",
  "li",
  "main",
  "section",
  "summary",
  "body",
  "tr",
  "td",
  "th",
  "thead",
  "tbody",
  "tfoot",
  "caption",
  "aside",
  "footer",
  "header",
  "nav",
]);

/** Inline tags Markdown renders; every other inline tag is unwrapped. */
const MARKDOWN_INLINE_TAGS: ReadonlySet<string> = new Set([
  "strong",
  "b",
  "em",
  "i",
  "del",
  "s",
  "code",
  "br",
  "u",
  "sub",
  "sup",
]);

/** Table-structure tags a candidate climbs out of to the whole table or list. */
const STRUCTURAL_TAGS: ReadonlySet<string> = new Set([
  "tr",
  "tbody",
  "thead",
  "tfoot",
  "li",
  "dt",
  "dd",
]);

/** Tags whose content is text even inside a figure. */
const FIGURE_TEXT_TAGS: ReadonlySet<string> = new Set([
  "table",
  "blockquote",
  "pre",
  "code",
]);

/** Tags that mark a table as holding data. */
const TABLE_HEADER_TAGS: ReadonlySet<string> = new Set([
  "th",
  "thead",
  "caption",
]);

/** `<ol type>` values Markdown conversion numbers by. */
const ORDERED_LIST_TYPES: ReadonlySet<string> = new Set([
  "1",
  "a",
  "A",
  "i",
  "I",
]);

const APP_SHELL_IDS: ReadonlySet<string> = new Set([
  "root",
  "app",
  "__next",
  "__nuxt",
  "___gatsby",
  "svelte",
  "app-root",
]);

const APP_SHELL_ATTRIBUTES = [
  "data-reactroot",
  "ng-version",
  "ng-app",
  "data-v-app",
  "data-server-rendered",
] as const;

type NodeStats = {
  /** Text weight with whitespace runs counted once (`measureText`). */
  text: number;
  /** The part of `text` inside links. */
  linkText: number;
  /** Clause punctuation marks in the text. */
  punctuation: number;
  /** Contains the page's main region or its heading. */
  holdsMainMarker: boolean;
  /** Contains an element that starts a block. */
  holdsBlock: boolean;
  /** Contains a table, a block quotation, preformatted text or code. */
  holdsFigureText: boolean;
  holdsTable: boolean;
  holdsHeading: boolean;
  /** Contains a header cell, a table head or a caption. */
  holdsTableHeader: boolean;
};

const emptyStats = (): NodeStats => ({
  text: 0,
  linkText: 0,
  punctuation: 0,
  holdsMainMarker: false,
  holdsBlock: false,
  holdsFigureText: false,
  holdsTable: false,
  holdsHeading: false,
  holdsTableHeader: false,
});

const EMPTY_STATS: Readonly<NodeStats> = emptyStats();

const tagOf = (el: Element): string => el.tagName.toLowerCase();

const roleOf = (el: Element): string =>
  (el.attribs["role"] ?? "").toLowerCase();

/** Lowercase class and id words: `entry-content` gives `entry`, `content`. */
const nameTokens = (el: Element): string[] =>
  `${el.attribs["class"] ?? ""} ${el.attribs["id"] ?? ""}`
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token !== "");

const classWeight = (el: Element): number => {
  let weight = 0;
  const tokens = nameTokens(el);
  if (tokens.some((token) => NEGATIVE_TOKEN.test(token))) {
    weight -= CLASS_WEIGHT;
  }
  if (tokens.some((token) => POSITIVE_TOKEN.test(token))) {
    weight += CLASS_WEIGHT;
  }
  return weight;
};

const isFootnoteHost = (el: Element): boolean =>
  FOOTNOTE_ROLES.has(roleOf(el)) ||
  (el.attribs["epub:type"] ?? "")
    .toLowerCase()
    .split(/\s+/u)
    .some((type) => FOOTNOTE_EPUB_TYPES.has(type)) ||
  nameTokens(el).some((token) => FOOTNOTE_TOKEN.test(token));

const isHiddenByMarkup = (el: Element): boolean => {
  if (el.attribs["hidden"] !== undefined) {
    return true;
  }
  if ((el.attribs["aria-hidden"] ?? "").toLowerCase() === "true") {
    return true;
  }
  const style = (el.attribs["style"] ?? "").toLowerCase().replace(/\s+/gu, "");
  return style.includes("display:none") || style.includes("visibility:hidden");
};

/** The page's own main region; an `article` may be a comment or a teaser. */
const isPageMain = (el: Element): boolean =>
  tagOf(el) === "main" || roleOf(el) === "main";

const isSemanticMain = (el: Element): boolean => {
  const tag = tagOf(el);
  return (
    tag === "main" ||
    tag === "article" ||
    roleOf(el) === "main" ||
    isMarkedArticleBody(el)
  );
};

/** Microdata naming the element as the article's body. */
const isMarkedArticleBody = (el: Element): boolean =>
  (el.attribs["itemprop"] ?? "")
    .toLowerCase()
    .split(/\s+/u)
    .includes("articlebody");

const isWhitespace = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 13 || code === 12;

/** Hangul Jamo, CJK and kana blocks, Hangul syllables, fullwidth forms. */
const isWideChar = (code: number): boolean =>
  (code >= 0x11_00 && code <= 0x11_ff) ||
  (code >= 0x2e_80 && code <= 0x9f_ff) ||
  (code >= 0xa9_60 && code <= 0xa9_7f) ||
  (code >= 0xac_00 && code <= 0xd7_af) ||
  (code >= 0xf9_00 && code <= 0xfa_ff) ||
  (code >= 0xff_00 && code <= 0xff_60) ||
  (code >= 0x2_00_00 && code <= 0x3_13_4f);

type TextMeasure = {
  /** Characters with each whitespace run counted once. */
  chars: number;
  /** `chars` with wide characters weighted (`WIDE_CHAR_WEIGHT`). */
  weight: number;
  punctuation: number;
};

const measureText = (text: string): TextMeasure => {
  let chars = 0;
  let weight = 0;
  let punctuation = 0;
  let inSpace = true;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.codePointAt(index) ?? 0;
    if (code > 0xff_ff) {
      index += 1;
    }
    if (isWhitespace(code)) {
      if (!inSpace) {
        chars += 1;
        weight += 1;
      }
      inSpace = true;
      continue;
    }
    inSpace = false;
    chars += 1;
    weight += isWideChar(code) ? WIDE_CHAR_WEIGHT : 1;
    if (CLAUSE_PUNCTUATION.has(code)) {
      punctuation += 1;
    }
  }
  return { chars, weight, punctuation };
};

const endsSentence = (text: string): boolean =>
  SENTENCE_ENDS.has(text.trimEnd().at(-1) ?? "");

type Analysis = {
  removed: Set<Element>;
  stats: Map<Element, NodeStats>;
  semanticContainers: Element[];
  layoutTables: Set<Element>;
  appShellMarker: boolean;
  noscriptMentionsScript: boolean;
};

const textOf = (node: AnyNode, removed: ReadonlySet<Element>): string => {
  if (isText(node)) {
    return node.data;
  }
  if (isTag(node) && !removed.has(node)) {
    return node.children.map((child) => textOf(child, removed)).join("");
  }
  return "";
};

/** Records the markers of a page that renders its content with JavaScript. */
const noteScriptMarkers = (el: Element, analysis: Analysis): void => {
  if (
    APP_SHELL_IDS.has((el.attribs["id"] ?? "").toLowerCase()) ||
    APP_SHELL_ATTRIBUTES.some((name) => el.attribs[name] !== undefined)
  ) {
    analysis.appShellMarker = true;
  }
  if (
    tagOf(el) === "noscript" &&
    /javascript/iu.test(textOf(el, analysis.removed))
  ) {
    analysis.noscriptMentionsScript = true;
  }
};

/** Elements dropped by tag, role or hiding markup, whatever they hold. */
const isDroppedByMarkup = (el: Element): boolean => {
  const tag = tagOf(el);
  return (
    (DROPPED_TAGS.has(tag) &&
      !(FOOTNOTE_HOST_TAGS.has(tag) && isFootnoteHost(el))) ||
    DROPPED_ROLES.has(roleOf(el)) ||
    isHiddenByMarkup(el)
  );
};

/** Elements dropped for what their names and contents say they are. */
const isFurniture = (
  el: Element,
  { text, holdsMainMarker, holdsFigureText }: NodeStats,
): boolean => {
  const tag = tagOf(el);
  const tokens = nameTokens(el);
  const negative =
    tokens.some((token) => FURNITURE_TOKEN.test(token)) ||
    (tokens.some((token) => NEGATIVE_TOKEN.test(token)) &&
      !tokens.some((token) => POSITIVE_TOKEN.test(token)));
  if (
    negative &&
    !isFootnoteHost(el) &&
    !holdsMainMarker &&
    !isPageMain(el) &&
    tag !== "body" &&
    tag !== "html"
  ) {
    return true;
  }
  // A form that wraps the whole page (as some server frameworks emit) is
  // kept; a form that only holds controls and short labels is furniture.
  if (tag === "form") {
    return text < MIN_CONTENT_CHARS && !holdsMainMarker;
  }
  // A figure is an image with its caption unless it frames a table, a
  // quotation or code, which are text.
  return tag === "figure" && !holdsFigureText;
};

/**
 * A table lays out the page rather than holding data when it says so, nests
 * another table, or holds headings without any header cell or caption. Its
 * cells are read as blocks instead of a Markdown table.
 */
const isLayoutTable = (table: Element, stats: NodeStats): boolean =>
  LAYOUT_TABLE_ROLES.has(roleOf(table)) ||
  stats.holdsTable ||
  (stats.holdsHeading && !stats.holdsTableHeader);

const addText = (stats: NodeStats, text: string, insideLink: boolean): void => {
  const measured = measureText(text);
  stats.text += measured.weight;
  stats.punctuation += measured.punctuation;
  if (insideLink) {
    stats.linkText += measured.weight;
  }
};

const addChild = (
  stats: NodeStats,
  child: Element,
  held: Readonly<NodeStats>,
): void => {
  const tag = tagOf(child);
  stats.text += held.text;
  stats.linkText += held.linkText;
  stats.punctuation += held.punctuation;
  stats.holdsMainMarker ||=
    held.holdsMainMarker || isPageMain(child) || tag === "h1";
  stats.holdsBlock ||= held.holdsBlock || BLOCK_TAGS.has(tag);
  stats.holdsFigureText ||= held.holdsFigureText || FIGURE_TEXT_TAGS.has(tag);
  stats.holdsTable ||= held.holdsTable || tag === "table";
  stats.holdsHeading ||= held.holdsHeading || HEADING_TAGS.has(tag);
  stats.holdsTableHeader ||=
    held.holdsTableHeader || TABLE_HEADER_TAGS.has(tag);
};

/** Visits an element's children and sums what the kept ones hold. */
const measureChildren = (
  el: Element,
  insideLink: boolean,
  analysis: Analysis,
): NodeStats => {
  const stats = emptyStats();
  for (const child of el.children) {
    if (isText(child)) {
      addText(stats, child.data, insideLink);
    } else if (isTag(child)) {
      const held = visit(child, insideLink, analysis);
      if (!analysis.removed.has(child)) {
        addChild(stats, child, held);
      }
    }
  }
  return stats;
};

const record = (el: Element, stats: NodeStats, analysis: Analysis): void => {
  if (tagOf(el) === "table" && isLayoutTable(el, stats)) {
    analysis.layoutTables.add(el);
  }
  analysis.stats.set(el, stats);
};

/**
 * One post-order step: decides whether the element is boilerplate and
 * measures what a kept one holds. A removal decided at an element depends
 * only on its own subtree, so the walk is order-independent.
 */
const visit = (
  el: Element,
  insideLink: boolean,
  analysis: Analysis,
): NodeStats => {
  noteScriptMarkers(el, analysis);
  if (isDroppedByMarkup(el)) {
    analysis.removed.add(el);
    return EMPTY_STATS;
  }
  const stats = measureChildren(el, insideLink || tagOf(el) === "a", analysis);
  if (isFurniture(el, stats)) {
    analysis.removed.add(el);
    return EMPTY_STATS;
  }
  if (isSemanticMain(el)) {
    analysis.semanticContainers.push(el);
  }
  record(el, stats, analysis);
  return stats;
};

const analyze = (body: Element): Analysis => {
  const analysis: Analysis = {
    removed: new Set(),
    stats: new Map(),
    semanticContainers: [],
    layoutTables: new Set(),
    appShellMarker: false,
    noscriptMentionsScript: false,
  };
  visit(body, false, analysis);
  return analysis;
};

const statsOf = (analysis: Analysis, el: Element): Readonly<NodeStats> =>
  analysis.stats.get(el) ?? EMPTY_STATS;

const linkDensity = (stats: Readonly<NodeStats>): number =>
  stats.text === 0 ? 0 : stats.linkText / stats.text;

const tagBaseScore = (tag: string): number => {
  switch (tag) {
    case "div":
    case "article":
    case "section":
    case "main":
      return 5;
    case "pre":
    case "td":
    case "blockquote":
      return 3;
    case "address":
    case "ol":
    case "ul":
    case "dl":
    case "dd":
    case "dt":
    case "li":
    case "form":
      return -3;
    case "th":
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return -5;
    default:
      return 0;
  }
};

const keptChildElements = (el: Element, analysis: Analysis): Element[] =>
  el.children.filter(
    (child): child is Element => isTag(child) && !analysis.removed.has(child),
  );

/** A `div`-like element whose content is all inline reads as one paragraph. */
const isParagraphLike = (el: Element, analysis: Analysis): boolean => {
  const tag = tagOf(el);
  if (SCORED_TAGS.has(tag)) {
    return true;
  }
  return (
    (tag === "div" || tag === "section" || tag === "span") &&
    !statsOf(analysis, el).holdsBlock
  );
};

type Scores = Map<Element, number>;

const contentScore = ({
  text,
  punctuation,
}: Pick<NodeStats, "text" | "punctuation">): number =>
  1 + punctuation + Math.min(Math.floor(text / 100), 3);

/** Text and inline elements between an element's block children, measured. */
const inlineRuns = (el: Element, analysis: Analysis): NodeStats[] => {
  const runs: NodeStats[] = [];
  let run = emptyStats();
  for (const child of el.children) {
    if (isText(child)) {
      addText(run, child.data, false);
    } else if (isTag(child) && !analysis.removed.has(child)) {
      if (BLOCK_TAGS.has(tagOf(child))) {
        runs.push(run);
        run = emptyStats();
      } else {
        addChild(run, child, statsOf(analysis, child));
      }
    }
  }
  runs.push(run);
  return runs;
};

const scoreCandidates = (body: Element, analysis: Analysis): Scores => {
  const scores: Scores = new Map();
  const credit = (el: Element, amount: number): void => {
    if (!scores.has(el)) {
      scores.set(el, tagBaseScore(tagOf(el)) + classWeight(el));
    }
    scores.set(el, (scores.get(el) ?? 0) + amount);
  };
  /** A paragraph's score goes to its container fully and the next one up by half. */
  const creditParagraph = (container: Element, score: number): void => {
    credit(container, score);
    const above = container.parent;
    if (above !== null && isTag(above)) {
      credit(above, score / 2);
    }
  };

  const pending: Element[] = [body];
  for (let el = pending.pop(); el !== undefined; el = pending.pop()) {
    const children = keptChildElements(el, analysis);
    if (isParagraphLike(el, analysis) && el !== body) {
      const stats = statsOf(analysis, el);
      const parent = el.parent;
      if (
        stats.text >= MIN_PARAGRAPH_CHARS &&
        parent !== null &&
        isTag(parent)
      ) {
        creditParagraph(parent, contentScore(stats));
      }
      // Lists and tables inside a paragraph-like block still score below it.
      if (!SCORED_TAGS.has(tagOf(el)) || tagOf(el) === "li") {
        pushEach(pending, children.toReversed());
      }
      continue;
    }
    // Text written straight into a container, between its blocks, reads as
    // paragraphs of that container.
    for (const run of inlineRuns(el, analysis)) {
      if (run.text >= MIN_PARAGRAPH_CHARS) {
        creditParagraph(el, contentScore(run));
      }
    }
    pushEach(pending, children.toReversed());
  }

  for (const [el, score] of scores) {
    scores.set(el, score * (1 - linkDensity(statsOf(analysis, el))));
  }
  return scores;
};

const climbStructure = (el: Element): Element => {
  let current = el;
  while (STRUCTURAL_TAGS.has(tagOf(current))) {
    const parent = current.parent;
    if (parent === null || !isTag(parent)) {
      break;
    }
    current = parent;
  }
  return current;
};

const topCandidate = (scores: Scores): Element | undefined => {
  let best: Element | undefined;
  let bestScore = Number.NEGATIVE_INFINITY;
  // Map iteration follows insertion, which follows document order, so ties
  // resolve to the earliest container and the choice is deterministic.
  for (const [el, score] of scores) {
    if (score > bestScore) {
      best = el;
      bestScore = score;
    }
  }
  return best;
};

/** The top candidate plus siblings that hold text of the same kind. */
const mergeSiblings = (
  top: Element,
  scores: Scores,
  analysis: Analysis,
): Element[] => {
  const parent = top.parent;
  if (parent === null || !isTag(parent)) {
    return [top];
  }
  const topScore = scores.get(top) ?? 0;
  const threshold = Math.max(10, topScore * 0.2);
  const topClass = top.attribs["class"] ?? "";
  return keptChildElements(parent, analysis).filter((sibling) => {
    if (sibling === top) {
      return true;
    }
    const sameClassBonus =
      topClass !== "" && sibling.attribs["class"] === topClass
        ? topScore * 0.2
        : 0;
    if ((scores.get(sibling) ?? 0) + sameClassBonus >= threshold) {
      return true;
    }
    if (
      !isParagraphLike(sibling, analysis) ||
      HEADING_TAGS.has(tagOf(sibling))
    ) {
      return false;
    }
    const stats = statsOf(analysis, sibling);
    const density = linkDensity(stats);
    if (
      stats.text > SIBLING_PARAGRAPH_MIN_CHARS &&
      density < LINK_DENSITY_SIBLING_MAX
    ) {
      return true;
    }
    return (
      stats.text > 0 &&
      density === 0 &&
      endsSentence(textOf(sibling, analysis.removed))
    );
  });
};

const chooseSemanticContainer = (
  analysis: Analysis,
  top: Element | undefined,
): Element | undefined => {
  let chosen: Element | undefined;
  for (const container of analysis.semanticContainers) {
    const stats = statsOf(analysis, container);
    if (stats.text < MIN_SEMANTIC_CHARS || linkDensity(stats) > 0.5) {
      continue;
    }
    if (top !== undefined && !contains(container, top) && container !== top) {
      continue;
    }
    // Containers are recorded in post-order, so an inner article comes before
    // the main that holds it; the innermost container holding the best
    // candidate is the tightest semantic boundary.
    chosen ??= container;
  }
  return chosen;
};

const contains = (ancestor: Element, node: Element): boolean => {
  for (let current = node.parent; current !== null; current = current.parent) {
    if (current === ancestor) {
      return true;
    }
  }
  return false;
};

// --- Notes ------------------------------------------------------------------

const fragmentId = (href: string): string | undefined => {
  if (!href.startsWith("#") || href.length < 2) {
    return undefined;
  }
  const raw = href.slice(1);
  const decoded = Result.try(() => decodeURIComponent(raw));
  return Result.isOk(decoded) ? decoded.value : raw;
};

/** Ids the content links to with a note marker (`<a href="#fn1">1</a>`). */
const noteReferenceIds = (
  roots: readonly Element[],
  analysis: Analysis,
): Set<string> => {
  const ids = new Set<string>();
  const pending = [...roots];
  for (let el = pending.pop(); el !== undefined; el = pending.pop()) {
    if (analysis.removed.has(el)) {
      continue;
    }
    if (tagOf(el) !== "a") {
      pushEach(pending, el.children.filter(isTag));
      continue;
    }
    const id = fragmentId((el.attribs["href"] ?? "").trim());
    if (
      id !== undefined &&
      (roleOf(el) === "doc-noteref" ||
        (statsOf(analysis, el).text <= NOTE_REFERENCE_MAX_CHARS &&
          NOTE_REFERENCE_TEXT.test(textOf(el, analysis.removed).trim())))
    ) {
      ids.add(id);
    }
  }
  return ids;
};

/** The block a note target belongs to: its list when it is a list item. */
const noteBlockOf = (target: Element): Element | undefined => {
  let block = target;
  while (!BLOCK_TAGS.has(tagOf(block))) {
    const parent = block.parent;
    if (parent === null || !isTag(parent)) {
      return undefined;
    }
    block = parent;
  }
  const parent = block.parent;
  if (
    (tagOf(block) === "li" || tagOf(block) === "dt" || tagOf(block) === "dd") &&
    parent !== null &&
    isTag(parent)
  ) {
    return parent;
  }
  return ["body", "main", "article"].includes(tagOf(block)) ? undefined : block;
};

/**
 * The notes the content refers to that sit outside it (a footnote list after
 * the article, in an aside or the page footer), in document order. Found by
 * the content's own links, so they are kept whatever language the page
 * names them in.
 */
const noteBlocks = (
  body: Element,
  roots: readonly Element[],
  analysis: Analysis,
): Element[] => {
  const ids = noteReferenceIds(roots, analysis);
  if (ids.size === 0) {
    return [];
  }
  const blocks: Element[] = [];
  const pending: Element[] = [body];
  for (let el = pending.pop(); el !== undefined; el = pending.pop()) {
    const id = el.attribs["id"];
    const block = id !== undefined && ids.has(id) ? noteBlockOf(el) : undefined;
    if (
      block !== undefined &&
      !blocks.includes(block) &&
      !blocks.some((kept) => contains(kept, block)) &&
      !roots.some(
        (root) =>
          root === block || contains(root, block) || contains(block, root),
      )
    ) {
      blocks.push(block);
      continue;
    }
    pushEach(pending, el.children.filter(isTag).toReversed());
  }
  return blocks;
};

/** Measures a note block the main walk dropped, keeping the block itself. */
const analyzeNote = (block: Element, analysis: Analysis): void => {
  if (analysis.stats.has(block)) {
    return;
  }
  analysis.removed.delete(block);
  record(block, measureChildren(block, false, analysis), analysis);
};

// --- Serialization -----------------------------------------------------------

const escapeHtmlText = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const escapeHtmlAttribute = (text: string): string =>
  escapeHtmlText(text).replaceAll('"', "&quot;");

const resolveHref = (href: string, pageUrl: string): string | undefined => {
  const trimmed = href.trim();
  if (trimmed.startsWith("#")) {
    return trimmed;
  }
  const url = URL.parse(trimmed, pageUrl);
  if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) {
    return undefined;
  }
  return url.href;
};

type SerializeContext = {
  analysis: Analysis;
  pageUrl: string;
  out: string[];
  /** Characters still wanted; once spent, further blocks are left out. */
  remaining: number;
  /** A block was left out for the character budget. */
  cut: boolean;
};

/** Whether the budget is spent; records that content was left out. */
const budgetSpent = (context: SerializeContext): boolean => {
  if (context.remaining > 0) {
    return false;
  }
  context.cut = true;
  return true;
};

const serializeInlineChildren = (
  nodes: readonly AnyNode[],
  context: SerializeContext,
): void => {
  for (const node of nodes) {
    serializeInline(node, context);
  }
};

const serializeInline = (node: AnyNode, context: SerializeContext): void => {
  if (isText(node)) {
    context.remaining -= measureText(node.data).chars;
    context.out.push(escapeHtmlText(node.data));
    return;
  }
  if (!isTag(node) || context.analysis.removed.has(node)) {
    return;
  }
  const tag = tagOf(node);
  if (tag === "a") {
    const href = resolveHref(node.attribs["href"] ?? "", context.pageUrl);
    if (href === undefined) {
      serializeInlineChildren(node.children, context);
      return;
    }
    context.out.push(`<a href="${escapeHtmlAttribute(href)}">`);
    serializeInlineChildren(node.children, context);
    context.out.push("</a>");
    return;
  }
  if (tag === "br") {
    context.out.push("<br>");
    return;
  }
  if (MARKDOWN_INLINE_TAGS.has(tag)) {
    context.out.push(`<${tag}>`);
    serializeInlineChildren(node.children, context);
    context.out.push(`</${tag}>`);
    return;
  }
  if (BLOCK_TAGS.has(tag)) {
    // A block inside inline-only content (a table cell, a heading) reads as
    // a line of its own.
    context.out.push(" ");
    serializeInlineChildren(node.children, context);
    context.out.push("<br>");
    return;
  }
  serializeInlineChildren(node.children, context);
};

/** Children of a block, with each run of inline content wrapped as a paragraph. */
const serializeFlow = (
  nodes: readonly AnyNode[],
  context: SerializeContext,
): void => {
  let inlineRun: AnyNode[] = [];
  const flush = () => {
    if (inlineRun.some((node) => !isText(node) || node.data.trim() !== "")) {
      context.out.push("<p>");
      serializeInlineChildren(inlineRun, context);
      context.out.push("</p>");
    }
    inlineRun = [];
  };
  for (const node of nodes) {
    if (isTag(node) && context.analysis.removed.has(node)) {
      continue;
    }
    if (isTag(node) && BLOCK_TAGS.has(tagOf(node))) {
      flush();
      if (budgetSpent(context)) {
        return;
      }
      serializeBlock(node, context);
      continue;
    }
    inlineRun.push(node);
  }
  flush();
};

const serializeTableCells = (el: Element, context: SerializeContext): void => {
  for (const child of keptChildElements(el, context.analysis)) {
    const tag = tagOf(child);
    if (["thead", "tbody", "tfoot", "tr"].includes(tag)) {
      if (tag === "tr" && budgetSpent(context)) {
        return;
      }
      context.out.push(`<${tag}>`);
      serializeTableCells(child, context);
      context.out.push(`</${tag}>`);
    } else if (tag === "td" || tag === "th" || tag === "caption") {
      context.out.push(`<${tag}>`);
      serializeInlineChildren(child.children, context);
      context.out.push(`</${tag}>`);
    }
  }
};

const serializeList = (el: Element, context: SerializeContext): void => {
  const tag = tagOf(el);
  const start = el.attribs["start"]?.trim();
  const type = el.attribs["type"]?.trim();
  const attributes =
    tag === "ol"
      ? [
          start !== undefined && /^\d{1,9}$/u.test(start)
            ? ` start="${start}"`
            : "",
          type !== undefined && ORDERED_LIST_TYPES.has(type)
            ? ` type="${type}"`
            : "",
        ].join("")
      : "";
  context.out.push(`<${tag}${attributes}>`);
  for (const child of keptChildElements(el, context.analysis)) {
    if (budgetSpent(context)) {
      break;
    }
    context.out.push("<li>");
    serializeFlow(tagOf(child) === "li" ? child.children : [child], context);
    context.out.push("</li>");
  }
  context.out.push(`</${tag}>`);
};

const serializeBlock = (el: Element, context: SerializeContext): void => {
  const tag = tagOf(el);
  switch (tag) {
    case "p":
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      context.out.push(`<${tag}>`);
      serializeInlineChildren(el.children, context);
      context.out.push(`</${tag}>`);
      return;
    case "pre": {
      const text = textOf(el, context.analysis.removed);
      context.remaining -= measureText(text).chars;
      context.out.push(`<pre>${escapeHtmlText(text)}</pre>`);
      return;
    }
    case "hr":
      context.out.push("<hr>");
      return;
    case "blockquote":
      context.out.push("<blockquote>");
      serializeFlow(el.children, context);
      context.out.push("</blockquote>");
      return;
    case "ul":
    case "ol":
      serializeList(el, context);
      return;
    case "table":
      if (context.analysis.layoutTables.has(el)) {
        serializeLayoutTable(el, context);
        return;
      }
      context.out.push("<table>");
      serializeTableCells(el, context);
      context.out.push("</table>");
      return;
    default:
      serializeContainer(el, context);
  }
};

/** A container with only inline content is one paragraph; otherwise its flow. */
const serializeContainer = (el: Element, context: SerializeContext): void => {
  if (!statsOf(context.analysis, el).holdsBlock) {
    context.out.push("<p>");
    serializeInlineChildren(el.children, context);
    context.out.push("</p>");
    return;
  }
  serializeFlow(el.children, context);
};

/** A layout table's cells and caption, each read as a block of its own. */
const serializeLayoutTable = (el: Element, context: SerializeContext): void => {
  for (const child of keptChildElements(el, context.analysis)) {
    const tag = tagOf(child);
    if (tag === "td" || tag === "th" || tag === "caption") {
      serializeFlow(child.children, context);
    } else {
      serializeLayoutTable(child, context);
    }
  }
};

type Serialized = { markdown: string; cut: boolean };

const toMarkdown = (
  elements: readonly Element[],
  analysis: Analysis,
  { pageUrl, maxChars }: { pageUrl: string; maxChars: number },
): Serialized => {
  const context: SerializeContext = {
    analysis,
    pageUrl,
    out: [],
    remaining: maxChars,
    cut: false,
  };
  for (const el of elements) {
    if (budgetSpent(context)) {
      break;
    }
    if (BLOCK_TAGS.has(tagOf(el))) {
      serializeBlock(el, context);
    } else {
      serializeFlow([el], context);
    }
  }
  return {
    markdown: htmlToMarkdown(context.out.join("")).trim(),
    cut: context.cut,
  };
};

// --- Document ---------------------------------------------------------------

/** A page past one of the budgets above. */
class PageBudgetExceeded extends TaggedError("PageBudgetExceeded")<{
  message: string;
}> {}

/** The HTML tooling failed on a page in a way no budget accounts for. */
export class HtmlReadFailed extends TaggedError("HtmlReadFailed")<{
  message: string;
  cause: unknown;
}> {}

type ReadFailure = PageBudgetExceeded | HtmlReadFailed;

const hasMoreRawTextOpeners = (html: string, limit: number): boolean => {
  let openers = 0;
  for (const _opener of html.matchAll(RAW_TEXT_OPENER)) {
    openers += 1;
    if (openers > limit) {
      return true;
    }
  }
  return false;
};

/**
 * The document with its scripts and style sheets emptied: they hold most of a
 * large page's characters and none of its content. JSON-LD stays for the
 * metadata. The native rewriter tokenizes as a browser does, so a `<script`
 * in a comment, an attribute or a `<textarea>`, and a `</script` that does
 * not end the script, are read as the parser reads them.
 */
const withoutScriptText = (html: string): Result<string, ReadFailure> => {
  if (hasMoreRawTextOpeners(html, MAX_RAW_TEXT_ELEMENTS)) {
    return Result.err(
      new PageBudgetExceeded({
        message: "page holds more script and style elements than are read",
      }),
    );
  }
  const rewriter = new HTMLRewriter()
    .on("script", {
      element: (script) => {
        if (!isJsonLdType(script.getAttribute("type"))) {
          script.setInnerContent("");
        }
      },
    })
    .on("style", {
      element: (style) => {
        style.setInnerContent("");
      },
    });
  return Result.try({
    try: () => rewriter.transform(html),
    catch: (cause) =>
      new HtmlReadFailed({
        message: "The HTML rewriter failed on a page",
        cause,
      }),
  });
};

/** The first `limit` UTF-16 units of `text`, never half a surrogate pair. */
const prefixOf = (text: string, limit: number): string => {
  // A code point past U+FFFF at the last kept unit starts a pair the cut splits.
  const splitsPair = (text.codePointAt(limit - 1) ?? 0) > 0xff_ff;
  return text.slice(0, splitsPair ? limit - 1 : limit);
};

/** Whether any element sits deeper than `limit`, without recursing. */
const deeperThan = (roots: readonly AnyNode[], limit: number): boolean => {
  const pending: { node: AnyNode; depth: number }[] = roots.map((node) => ({
    node,
    depth: 1,
  }));
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (!isTag(item.node)) {
      continue;
    }
    if (item.depth > limit) {
      return true;
    }
    for (const child of item.node.children) {
      pending.push({ node: child, depth: item.depth + 1 });
    }
  }
  return false;
};

const findBody = (roots: readonly AnyNode[]): Element | undefined => {
  const pending = roots.toReversed();
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (!isTag(node)) {
      continue;
    }
    if (tagOf(node) === "body") {
      return node;
    }
    pushEach(pending, node.children.toReversed());
  }
  return undefined;
};

const parseBounded = (html: string) =>
  loadWithAllocationBudget(html, MAX_DOM_ALLOCATIONS).mapError((error) =>
    HtmlAllocationBudgetExceeded.is(error)
      ? new PageBudgetExceeded({ message: error.message })
      : new HtmlReadFailed({
          message: "The HTML parser failed on a page",
          cause: error.cause,
        }),
  );

const failedRead = (error: ReadFailure): MainContentExtraction =>
  PageBudgetExceeded.is(error)
    ? { type: "too_complex" }
    : { type: "unparseable", error };

type ExtractMainContentOptions = {
  html: string;
  /** The page's final URL; relative links and the canonical URL resolve against it. */
  pageUrl: string;
  /** Characters of content wanted; the rest is left unserialized. */
  maxChars: number;
};

export const extractMainContent = ({
  html,
  pageUrl,
  maxChars,
}: ExtractMainContentOptions): MainContentExtraction => {
  const document = withoutScriptText(html);
  if (Result.isError(document)) {
    return failedRead(document.error);
  }
  const htmlCut = document.value.length > MAX_HTML_CHARS;
  const parsed = parseBounded(
    htmlCut ? prefixOf(document.value, MAX_HTML_CHARS) : document.value,
  );
  if (Result.isError(parsed)) {
    return failedRead(parsed.error);
  }
  const roots = parsed.value.root().contents().toArray();
  if (deeperThan(roots, MAX_DOM_DEPTH)) {
    return { type: "too_complex" };
  }
  const metadata = readPageMetadata(roots, pageUrl);
  // A frameset document has no body: its text lives in other documents.
  const body = findBody(roots);
  if (body === undefined) {
    return withFallbacks({
      serialized: { markdown: "", cut: htmlCut },
      source: MAIN_CONTENT_SOURCE.scoredContainer,
      metadata,
      appShell: true,
    });
  }
  const analysis = analyze(body);

  const scores = scoreCandidates(body, analysis);
  const scored = topCandidate(scores);
  const top = scored === undefined ? undefined : climbStructure(scored);
  const semantic = chooseSemanticContainer(analysis, top);

  const merged =
    top === undefined ? undefined : mergeSiblings(top, scores, analysis);
  const mergedText =
    merged?.reduce((sum, el) => sum + statsOf(analysis, el).text, 0) ?? 0;

  const semanticWins =
    semantic !== undefined &&
    mergedText < statsOf(analysis, semantic).text * SEMANTIC_COVERAGE;
  const source = semanticWins
    ? MAIN_CONTENT_SOURCE.semanticContainer
    : MAIN_CONTENT_SOURCE.scoredContainer;
  const contentRoots = semanticWins ? [semantic] : (merged ?? [body]);
  const notes = noteBlocks(body, contentRoots, analysis);
  for (const note of notes) {
    analyzeNote(note, analysis);
  }
  const serialized = toMarkdown([...contentRoots, ...notes], analysis, {
    pageUrl,
    maxChars,
  });
  return withFallbacks({
    serialized: {
      markdown: serialized.markdown,
      cut: serialized.cut || htmlCut,
    },
    source,
    metadata,
    appShell: analysis.appShellMarker || analysis.noscriptMentionsScript,
  });
};

type WithFallbacksOptions = {
  serialized: Serialized;
  source: MainContentSource;
  metadata: PageMetadata;
  /** The page marks itself as rendered by JavaScript. */
  appShell: boolean;
};

const weightOf = (text: string): number => measureText(text).weight;

type ContentExtraction = Extract<MainContentExtraction, { type: "content" }>;

/**
 * Too little extracted text: the article body the page's JSON-LD states, then
 * the description with the title. Only when those hold too little as well
 * does a page that marks itself as a JavaScript app ask for a browser; any
 * other page gives the longest text it has.
 */
const withFallbacks = ({
  serialized: { markdown, cut },
  source,
  metadata,
  appShell,
}: WithFallbacksOptions): MainContentExtraction => {
  const extracted: ContentExtraction = {
    type: "content",
    markdown,
    truncated: cut,
    source,
    metadata,
  };
  if (weightOf(markdown) >= MIN_CONTENT_CHARS) {
    return extracted;
  }
  const fallbacks: ContentExtraction[] = [];
  const structured = metadata.structuredArticleBody;
  if (structured !== undefined) {
    fallbacks.push({
      type: "content",
      markdown: structured,
      truncated: false,
      source: MAIN_CONTENT_SOURCE.structuredData,
      metadata,
    });
  }
  if (metadata.description !== undefined) {
    fallbacks.push({
      type: "content",
      markdown:
        metadata.title === undefined
          ? metadata.description
          : `${metadata.title}\n\n${metadata.description}`,
      truncated: false,
      source: MAIN_CONTENT_SOURCE.description,
      metadata,
    });
  }
  const sufficient = fallbacks.find(
    (fallback) => weightOf(fallback.markdown) >= MIN_CONTENT_CHARS,
  );
  if (sufficient !== undefined) {
    return sufficient;
  }
  if (appShell) {
    return { type: "requires_browser", metadata };
  }
  let longest = extracted;
  for (const fallback of fallbacks) {
    if (weightOf(fallback.markdown) > weightOf(longest.markdown)) {
      longest = fallback;
    }
  }
  return longest;
};
