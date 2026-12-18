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
 */
import { Result, TaggedError } from "better-result";

import { htmlToMarkdown } from "@stll/chat/html-to-markdown";
import { loadWithAllocationBudget } from "@stll/html/bounded";
import { isTag, isText } from "@stll/html/nodes";
import type { AnyNode, Element } from "@stll/html/nodes";

import { readPageMetadata } from "@/api/lib/web-search/page-reader/page-metadata";
import type { PageMetadata } from "@/api/lib/web-search/page-reader/page-metadata";

/** Bounds the DOM one page may build; a page past it is refused as too large. */
const MAX_DOM_ALLOCATIONS = 3_000_000;

/** Below this many characters of extracted text the fallbacks are tried. */
const MIN_CONTENT_CHARS = 250;
/** A semantic `main`/`article` container is preferred once it holds this much. */
const MIN_SEMANTIC_CHARS = 500;
/** A paragraph shorter than this scores nothing. */
const MIN_PARAGRAPH_CHARS = 25;
/** A page whose whole body holds less text than this may be an app shell. */
const APP_SHELL_MAX_BODY_CHARS = 200;

/**
 * The scored container and its siblings stand for a semantic container when
 * they hold this share of its text: the rest is the container's own furniture
 * (title block, date line, share buttons).
 */
const SEMANTIC_COVERAGE = 0.6;

const CLASS_WEIGHT = 25;
const LINK_DENSITY_SIBLING_MAX = 0.25;
const SIBLING_PARAGRAPH_MIN_CHARS = 80;

export const MAIN_CONTENT_SOURCE = {
  semanticContainer: "semantic-container",
  scoredContainer: "scored-container",
  structuredData: "structured-data",
  description: "description",
} as const;

export type MainContentSource =
  (typeof MAIN_CONTENT_SOURCE)[keyof typeof MAIN_CONTENT_SOURCE];

export type MainContentExtraction =
  | {
      type: "content";
      markdown: string;
      source: MainContentSource;
      metadata: PageMetadata;
    }
  | { type: "requires_browser"; metadata: PageMetadata }
  | { type: "too_complex" };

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

const NEGATIVE_TOKEN =
  /^(?:comments?|commentlist|cookies?|consent|gdpr|banners?|sidebars?|footers?|navs?|navbar|navigation|menus?|breadcrumbs?|related|share|sharing|social|promo|promos|promotion|subscribe|subscription|newsletter|paywall|ads?|advert|adverts|advertisement|sponsored|sponsor|popup|modal|overlay|outbrain|taboola|masthead|toolbar|pagination|pager|tags?|byline|author|skip|gallery|carousel|slideshow|slider|lightbox|credits?|captions?|photos?)$/u;
const POSITIVE_TOKEN =
  /^(?:articles?|body|content|contents|entry|main|posts?|text|story|prose|judgment|judgement|decision|statute|law)$/u;
const FOOTNOTE_TOKEN =
  /^(?:footnotes?|endnotes?|fn|fns|notes?|reflist|references)$/u;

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

const SENTENCE_PUNCTUATION = /[,;，、；]/gu;
const SENTENCE_END = /[.!?。]\s*$/u;

type NodeStats = {
  /** Text length with whitespace runs counted once. */
  text: number;
  /** The part of `text` inside links. */
  linkText: number;
  /** Contains the page's main region or its heading. */
  holdsMainMarker: boolean;
  /** Contains an element that starts a block. */
  holdsBlock: boolean;
};

const EMPTY_STATS: NodeStats = {
  text: 0,
  linkText: 0,
  holdsMainMarker: false,
  holdsBlock: false,
};

const tagOf = (el: Element): string => el.tagName.toLowerCase();

/** Lowercase class and id words: `entry-content` gives `entry`, `content`. */
const nameTokens = (el: Element): string[] =>
  `${el.attribs["class"] ?? ""} ${el.attribs["id"] ?? ""}`
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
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
  FOOTNOTE_ROLES.has((el.attribs["role"] ?? "").toLowerCase()) ||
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
  tagOf(el) === "main" || (el.attribs["role"] ?? "").toLowerCase() === "main";

const isSemanticMain = (el: Element): boolean => {
  const tag = tagOf(el);
  return (
    tag === "main" ||
    tag === "article" ||
    (el.attribs["role"] ?? "").toLowerCase() === "main" ||
    isMarkedArticleBody(el)
  );
};

/** Microdata naming the element as the article's body. */
const isMarkedArticleBody = (el: Element): boolean =>
  (el.attribs["itemprop"] ?? "")
    .toLowerCase()
    .split(/\s+/u)
    .includes("articlebody");

/** Text length with each whitespace run counted as one character. */
const collapsedLength = (text: string): number => {
  let length = 0;
  let inSpace = true;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.codePointAt(index);
    const space =
      code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
    if (space) {
      if (!inSpace) {
        length += 1;
      }
      inSpace = true;
    } else {
      length += 1;
      inSpace = false;
    }
  }
  return length;
};

type Analysis = {
  removed: Set<Element>;
  stats: Map<Element, NodeStats>;
  semanticContainers: Element[];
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

const FIGURE_TEXT_TAGS: ReadonlySet<string> = new Set([
  "table",
  "blockquote",
  "pre",
  "code",
]);

const holdsFigureText = (figure: Element, analysis: Analysis): boolean => {
  const pending = figure.children.filter(isTag);
  for (let el = pending.pop(); el !== undefined; el = pending.pop()) {
    if (analysis.removed.has(el)) {
      continue;
    }
    if (FIGURE_TEXT_TAGS.has(tagOf(el))) {
      return true;
    }
    pending.push(...el.children.filter(isTag));
  }
  return false;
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
    DROPPED_ROLES.has((el.attribs["role"] ?? "").toLowerCase()) ||
    isHiddenByMarkup(el)
  );
};

/** Elements dropped for what their names and contents say they are. */
const isFurniture = (
  el: Element,
  { text, holdsMainMarker }: NodeStats,
  analysis: Analysis,
): boolean => {
  const tag = tagOf(el);
  const tokens = nameTokens(el);
  const negative =
    tokens.some((token) => NEGATIVE_TOKEN.test(token)) &&
    !tokens.some((token) => POSITIVE_TOKEN.test(token));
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
  return tag === "figure" && !holdsFigureText(el, analysis);
};

/**
 * One post-order walk: decides which elements are boilerplate and measures
 * the text of every kept element. A removal decided at an element depends
 * only on its own subtree, so the walk is order-independent.
 */
const analyze = (body: Element): Analysis => {
  const analysis: Analysis = {
    removed: new Set(),
    stats: new Map(),
    semanticContainers: [],
    appShellMarker: false,
    noscriptMentionsScript: false,
  };

  const visit = (el: Element, insideLink: boolean): NodeStats => {
    const tag = tagOf(el);
    noteScriptMarkers(el, analysis);
    if (isDroppedByMarkup(el)) {
      analysis.removed.add(el);
      return EMPTY_STATS;
    }

    const isLink = tag === "a";
    let text = 0;
    let linkText = 0;
    let holdsMainMarker = false;
    let holdsBlock = false;
    for (const child of el.children) {
      if (isText(child)) {
        const length = collapsedLength(child.data);
        text += length;
        if (insideLink || isLink) {
          linkText += length;
        }
        continue;
      }
      if (!isTag(child)) {
        continue;
      }
      const childStats = visit(child, insideLink || isLink);
      if (analysis.removed.has(child)) {
        continue;
      }
      text += childStats.text;
      linkText += childStats.linkText;
      holdsMainMarker ||=
        childStats.holdsMainMarker ||
        isPageMain(child) ||
        tagOf(child) === "h1";
      holdsBlock ||= childStats.holdsBlock || BLOCK_TAGS.has(tagOf(child));
    }

    const stats = { text, linkText, holdsMainMarker, holdsBlock };
    if (isFurniture(el, stats, analysis)) {
      analysis.removed.add(el);
      return EMPTY_STATS;
    }
    if (isSemanticMain(el)) {
      analysis.semanticContainers.push(el);
    }
    analysis.stats.set(el, stats);
    return stats;
  };

  visit(body, false);
  return analysis;
};

const statsOf = (analysis: Analysis, el: Element): NodeStats =>
  analysis.stats.get(el) ?? EMPTY_STATS;

const linkDensity = (stats: NodeStats): number =>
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

const contentScore = (text: string, length: number): number =>
  1 +
  (text.match(SENTENCE_PUNCTUATION)?.length ?? 0) +
  Math.min(Math.floor(length / 100), 3);

/** Text and inline elements between an element's block children. */
const inlineRuns = (el: Element, analysis: Analysis): AnyNode[][] => {
  const runs: AnyNode[][] = [];
  let run: AnyNode[] = [];
  for (const child of el.children) {
    if (isTag(child) && analysis.removed.has(child)) {
      continue;
    }
    if (isTag(child) && BLOCK_TAGS.has(tagOf(child))) {
      runs.push(run);
      run = [];
      continue;
    }
    run.push(child);
  }
  runs.push(run);
  return runs.filter((nodes) => nodes.length > 0);
};

const nodeLength = (node: AnyNode, analysis: Analysis): number => {
  if (isText(node)) {
    return collapsedLength(node.data);
  }
  return isTag(node) ? statsOf(analysis, node).text : 0;
};

const runLength = (run: readonly AnyNode[], analysis: Analysis): number =>
  run.reduce((sum, node) => sum + nodeLength(node, analysis), 0);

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
        creditParagraph(
          parent,
          contentScore(textOf(el, analysis.removed), stats.text),
        );
      }
      // Lists and tables inside a paragraph-like block still score below it.
      if (!SCORED_TAGS.has(tagOf(el)) || tagOf(el) === "li") {
        pending.push(...children.toReversed());
      }
      continue;
    }
    // Text written straight into a container, between its blocks, reads as
    // paragraphs of that container.
    for (const run of inlineRuns(el, analysis)) {
      const length = runLength(run, analysis);
      if (length >= MIN_PARAGRAPH_CHARS) {
        const text = run.map((node) => textOf(node, analysis.removed)).join("");
        creditParagraph(el, contentScore(text, length));
      }
    }
    pending.push(...children.toReversed());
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
      SENTENCE_END.test(textOf(sibling, analysis.removed))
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

/**
 * A table is laid out for the page, not for data, when it nests another
 * table or its cells hold headings or several paragraphs. Its cells are read
 * as blocks instead of a Markdown table.
 */
const isLayoutTable = (table: Element, analysis: Analysis): boolean => {
  const pending = keptChildElements(table, analysis);
  for (let el = pending.pop(); el !== undefined; el = pending.pop()) {
    const tag = tagOf(el);
    if (tag === "table" || HEADING_TAGS.has(tag)) {
      return true;
    }
    if (tag === "td" || tag === "th") {
      const paragraphs = keptChildElements(el, analysis).filter((child) =>
        ["p", "div", "ul", "ol"].includes(tagOf(child)),
      );
      if (paragraphs.length >= 2) {
        return true;
      }
    }
    pending.push(...keptChildElements(el, analysis));
  }
  return false;
};

type SerializeContext = {
  analysis: Analysis;
  pageUrl: string;
  out: string[];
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
      context.out.push(`<${tag}>`);
      serializeTableCells(child, context);
      context.out.push(`</${tag}>`);
    } else if (tag === "td" || tag === "th") {
      context.out.push(`<${tag}>`);
      serializeInlineChildren(child.children, context);
      context.out.push(`</${tag}>`);
    } else if (tag === "caption") {
      context.out.push("<caption>");
      serializeInlineChildren(child.children, context);
      context.out.push("</caption>");
    }
  }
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
      context.out.push("<pre>");
      context.out.push(escapeHtmlText(textOf(el, context.analysis.removed)));
      context.out.push("</pre>");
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
    case "ol": {
      const start = el.attribs["start"];
      const startAttribute =
        tag === "ol" && start !== undefined && /^\d{1,9}$/u.test(start.trim())
          ? ` start="${start.trim()}"`
          : "";
      context.out.push(`<${tag}${startAttribute}>`);
      for (const child of keptChildElements(el, context.analysis)) {
        context.out.push("<li>");
        serializeFlow(
          tagOf(child) === "li" ? child.children : [child],
          context,
        );
        context.out.push("</li>");
      }
      context.out.push(`</${tag}>`);
      return;
    }
    case "table":
      if (isLayoutTable(el, context.analysis)) {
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

const serializeLayoutTable = (el: Element, context: SerializeContext): void => {
  for (const child of keptChildElements(el, context.analysis)) {
    const tag = tagOf(child);
    if (tag === "td" || tag === "th") {
      serializeFlow(child.children, context);
    } else if (tag !== "caption") {
      serializeLayoutTable(child, context);
    }
  }
};

const toMarkdown = (
  elements: readonly Element[],
  analysis: Analysis,
  pageUrl: string,
): string => {
  const context: SerializeContext = { analysis, pageUrl, out: [] };
  for (const el of elements) {
    if (BLOCK_TAGS.has(tagOf(el))) {
      serializeBlock(el, context);
    } else {
      serializeFlow([el], context);
    }
  }
  return htmlToMarkdown(context.out.join("")).trim();
};

/** Scripts anywhere in the document, head included. */
const countScripts = (roots: readonly AnyNode[]): number => {
  let count = 0;
  const pending = roots.toReversed();
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (!isTag(node)) {
      continue;
    }
    if (tagOf(node) === "script") {
      count += 1;
      continue;
    }
    pending.push(...node.children);
  }
  return count;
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
    pending.push(...node.children.toReversed());
  }
  return undefined;
};

class DomBudgetExceeded extends TaggedError("DomBudgetExceeded")<{
  message: string;
}> {}

const parseBounded = (html: string) =>
  Result.try({
    try: () =>
      loadWithAllocationBudget(html, {
        maxDomAllocations: MAX_DOM_ALLOCATIONS,
        reject: () => {
          throw new DomBudgetExceeded({
            message: "page DOM exceeds the allocation budget",
          });
        },
      }),
    catch: (cause) => cause,
  });

type ExtractMainContentOptions = {
  html: string;
  /** The page's final URL; relative links and the canonical URL resolve against it. */
  pageUrl: string;
};

export const extractMainContent = ({
  html,
  pageUrl,
}: ExtractMainContentOptions): MainContentExtraction => {
  const parsed = parseBounded(html);
  // Over the allocation budget, or nested past what the parser can hold.
  if (Result.isError(parsed)) {
    return { type: "too_complex" };
  }
  const roots = parsed.value.root().contents().toArray();
  const metadata = readPageMetadata(roots, pageUrl);
  // A frameset document has no body: its text lives in other documents.
  const body = findBody(roots);
  if (body === undefined) {
    return withFallbacks({
      markdown: "",
      source: MAIN_CONTENT_SOURCE.scoredContainer,
      metadata,
      appShell: true,
      bodyText: 0,
    });
  }
  const analysis = analyze(body);
  const bodyText = statsOf(analysis, body).text;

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
  const markdown = toMarkdown(contentRoots, analysis, pageUrl);
  return withFallbacks({
    markdown,
    source,
    metadata,
    appShell:
      analysis.appShellMarker ||
      analysis.noscriptMentionsScript ||
      (countScripts(roots) > 0 && bodyText < APP_SHELL_MAX_BODY_CHARS),
    bodyText,
  });
};

type WithFallbacksOptions = {
  markdown: string;
  source: MainContentSource;
  metadata: PageMetadata;
  appShell: boolean;
  bodyText: number;
};

/**
 * Too little extracted text: the article body the page's JSON-LD states, a
 * browser for an app shell, then the description with the title.
 */
const withFallbacks = ({
  markdown,
  source,
  metadata,
  appShell,
  bodyText,
}: WithFallbacksOptions): MainContentExtraction => {
  if (markdown.length >= MIN_CONTENT_CHARS) {
    return { type: "content", markdown, source, metadata };
  }
  const structured = metadata.structuredArticleBody;
  if (structured !== undefined && structured.length > markdown.length) {
    return {
      type: "content",
      markdown: structured,
      source: MAIN_CONTENT_SOURCE.structuredData,
      metadata,
    };
  }
  if (appShell || bodyText === 0) {
    return { type: "requires_browser", metadata };
  }
  if (
    metadata.description !== undefined &&
    metadata.description.length > markdown.length
  ) {
    return {
      type: "content",
      markdown:
        metadata.title === undefined
          ? metadata.description
          : `${metadata.title}\n\n${metadata.description}`,
      source: MAIN_CONTENT_SOURCE.description,
      metadata,
    };
  }
  return { type: "content", markdown, source, metadata };
};
