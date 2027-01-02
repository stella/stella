// parser-output-unchanged: adds normalizeInlines, which existing case-law parsers do not call; existing exports and parser outputs are unchanged.
// parser-output-unchanged: explicit script policies preserve the existing treatment of both HTML tags.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: pushEach moved to @stll/collections and preserves inline order.
// parser-output-unchanged: HTML parser bindings come from their package owner; DOM and serialization behavior are unchanged.
// parser-output-unchanged: span styles are read only under the opt-in `parseSpanStyle` option, which only cz-nss passes and cz-nss bumps its own version; every other walk is unchanged.
// parser-output-unchanged: note calls are read only under the opt-in `noteCall` option, which only us-courtlistener passes and us-courtlistener bumps its own version; every other walk is unchanged.
// parser-output-unchanged: [cz-uohs] its reader supplies text directly and retains the same footnote inlines; replay fixture fields are unchanged.
// parser-output-unchanged: [cz-ns] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-nss] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-us] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-regional] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [sk-courts] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [sk-us] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-findok] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [hu-bhgy] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [uk-fcl] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [pl-kis] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [pl-uokik] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [us-courtlistener] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: visible text walks the same nodes in the same order and skips the same script/style subtrees; inline and visible text output is unchanged.
// parser-output-unchanged: `<sup>` becomes a superscript only under the opt-in `superscripts` option; every walk without it unwraps it as before.
// parser-output-unchanged: exports the existing script/style exclusion as a selector so pl-tk can clean its owned DOM clone once; other parsers keep using the unchanged tag predicate.
// parser-output-unchanged: [cz-regional] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [sk-courts] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [sk-us] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [pl-sn] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [pl-nsa] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-courts] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-vfgh] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-vwgh] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-bvwg] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-lvwg] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-asylgh] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-ubas] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-uvs] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-verg] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-umse] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [at-bks] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [hu-bhgy] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [pl-uodo] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
// parser-output-unchanged: [us-courtlistener] The new legacy quarantine projection is unused by this source; existing inline and visible text output is unchanged.
/**
 * Shared inline-tree utilities for case-law HTML parsers.
 *
 * Every HTML court parser (cz-ns, cz-nss, cz-us, pl-courts) walks a
 * cheerio DOM into the canonical `Inline[]` tree, flattens that tree to
 * plain text, and strips a leading character prefix while preserving
 * nested formatting. These operations were duplicated per parser (with
 * `stripInlinePrefix` byte-for-byte identical between cz-nss and cz-us).
 * The genuine per-court differences — link sanitization and Aspose
 * `<span>`/`<img>` handling — are expressed as options so each parser
 * keeps a thin local alias over one core.
 */

import { panic } from "better-result";

import {
  inlineStyleIsAsposeSpacer,
  inlineStyleIsBold,
  inlineStyleIsInlineBlock,
  inlineStyleIsItalic,
} from "@stll/case-law-parsers/inline-style";
// parser-output-unchanged: the only text that changes is a digit directly before fraction markup, which gains a space; registered replay fixtures hold none.
import { createFractionSpacer } from "@stll/case-law-parsers/mixed-fraction";
// parser-output-unchanged: the visible-text helpers moved unchanged to visible-html-text.ts so AST validation can reuse them without importing the parser module.
import {
  EXCLUDED_HTML_SELECTOR,
  isExcludedHtmlTag,
  visibleHtmlText,
} from "@stll/case-law-parsers/visible-html-text";
import { pushEach } from "@stll/collections";
import type * as cheerio from "@stll/html";
import { type AnyNode, type Element, isTag, isText } from "@stll/html/nodes";
// parser-output-unchanged: imports the document AST from its package owner
import type { Inline, InlineText } from "@stll/legal-ast/document-ast";
import { plainTextOf } from "@stll/legal-ast/document-ast";
import { flattenInlineText } from "@stll/legal-ast/inline";
// parser-output-unchanged: the inline-line helpers moved unchanged to their package owner so library parsers can import them.
import { stripInlinePrefix } from "@stll/legal-ast/inline-line";

export { EXCLUDED_HTML_SELECTOR, isExcludedHtmlTag, visibleHtmlText };

/** Repair-only projection for quarantine identities stored before visible text. */
export const legacyQuarantineHtmlText = (
  el: cheerio.Cheerio<AnyNode>,
): string => el.text();

/** Nested table text belongs to the outer cell's inline tree, once. */
export const ownTableRows = (table: cheerio.Cheerio<AnyNode>) =>
  table
    .children("tr")
    .add(table.children("thead, tbody, tfoot").children("tr"));

/**
 * Append text to an inline list, dropping empty strings and coalescing
 * with the previous text node when their anonymization state matches.
 * Merging keeps the AST canonical (no redundant adjacent text nodes)
 * and ensures consecutive anonymized fragments render as a single
 * bracketed span. Plain-text output is identical either way, so search,
 * AI, citation extraction, and the AST validator are unaffected.
 */
export const appendTextInline = (
  target: Inline[],
  text: string,
  anonymized = false,
): void => {
  if (!text) {
    return;
  }

  const last = target.at(-1);
  if (
    last?.type === "text" &&
    last.anonymized === (anonymized ? true : undefined)
  ) {
    last.text += text;
    return;
  }

  target.push({
    type: "text",
    text,
    ...(anonymized && { anonymized: true as const }),
  });
};

/**
 * What a whitespace-only Aspose spacer span contributes to the inline
 * tree. The span's own glyphs do not encode the gap it paints — the
 * width lives in CSS (`width:36pt`) or in an `&nbsp;` run of arbitrary
 * length — so every such span yields the same canonical gap.
 *
 * Two characters, because cz-nss's letter-spacing reassembly reads one
 * space as a letter separator and two or more as a word boundary. Both
 * are U+00A0 rather than U+0020: HTML collapses runs of ordinary
 * whitespace, so an ordinary-space gap would be indistinguishable from
 * the indentation a pretty-printed export puts between two spans. Every
 * consumer folds the pair back to a single space through
 * `collapseSpacedLetters`.
 */
export const ASPOSE_SPACER_GAP = "\u00a0\u00a0";

/**
 * Class marking content the publisher anonymized. Everything inside the
 * element carries the flag, so a parser reading a subtree whose walk
 * starts below the marked element has to seed the state itself.
 */
export const ANONYMIZED_CLASS = "anon-block";

/** Unwrap where the publisher's output stays unchanged in this change. */
type ScriptReading = "keep" | "unwrap-output-unchanged";

export type ScriptPolicy = { sup: ScriptReading; sub: ScriptReading };

export type WalkInlinesOptions = {
  scripts: ScriptPolicy;
  /**
   * Map/validate `<a>` hrefs (e.g. `sanitizeUrl`, which returns
   * `undefined` for unsafe URLs). When omitted the raw `href` attribute
   * is kept verbatim.
   */
  sanitizeHref?: (href: string) => string | undefined;
  /** Emit `<img alt="...">` text as a text inline (Aspose headers). */
  parseImgAlt?: boolean;
  /**
   * Read emphasis from `<span style="font-weight/-style">` and skip
   * Aspose spacer spans (NSS Aspose.Words HTML).
   */
  parseSpanStyle?: boolean;
  /** Seed the anonymization flag for the whole subtree (pl-courts). */
  anonymized?: boolean;
  /**
   * Read emphasis from class names rather than tags or inline styles.
   * Cellar's `coj-*` XHTML marks every emphasis with a class on a
   * presentational `<span>` (`coj-bold`, `coj-italic`) and carries no
   * style attributes at all.
   */
  emphasisClasses?: { bold: readonly string[]; italic: readonly string[] };
  /**
   * Read an element as a publisher page boundary. An element it answers
   * for becomes that zero-width anchor, and its printed label leaves the
   * text axis; any other element is walked as usual.
   */
  pageAnchor?: (element: Element) => InlinePageAnchor | undefined;
  /**
   * Read an element as a call to a note in the same document: the href
   * returned becomes an in-document link around the element's words.
   */
  noteCall?: (element: Element) => string | undefined;
  /** Publisher classes that mark raised text on a span. */
  superscriptClasses?: readonly string[];
};

const isSuperscriptElement = (
  element: cheerio.Cheerio<AnyNode>,
  { scripts, superscriptClasses }: WalkInlinesOptions,
): boolean =>
  (scripts.sup === "keep" && element.is("sup")) ||
  (element.is("span") &&
    superscriptClasses?.some((name) => element.hasClass(name)) === true);

type ScriptType = "superscript" | "subscript";

const scriptType = (
  element: cheerio.Cheerio<AnyNode>,
  options: WalkInlinesOptions,
): ScriptType | undefined => {
  if (isSuperscriptElement(element, options)) {
    return "superscript";
  }
  if (options.scripts.sub === "keep" && element.is("sub")) {
    return "subscript";
  }
  return undefined;
};

type NoteCallOptions = {
  href: string;
  children: Inline[];
  script: ScriptType | undefined;
};

const noteCallInlines = ({
  href,
  children,
  script,
}: NoteCallOptions): Inline[] => {
  // A page anchor without printed words has nothing to click.
  if (plainTextOf(children).trim() === "") {
    return children;
  }
  return [
    {
      type: "link",
      href,
      children: script ? [{ type: script, children }] : children,
    },
  ];
};

type InlinePageAnchor = Extract<Inline, { type: "page-anchor" }>;

export const walkInlines = (
  $: cheerio.CheerioAPI,
  el: cheerio.Cheerio<AnyNode>,
  options: WalkInlinesOptions,
): Inline[] => {
  // Follows the text appended, in whichever wrapper it stands.
  const spacer = createFractionSpacer();
  const append = (
    target: Inline[],
    text: string,
    anonymized: boolean,
  ): void => {
    spacer.follow(text);
    appendTextInline(target, text, anonymized);
  };
  const appendFractionGap = (
    target: Inline[],
    element: Element,
    anonymized: boolean,
  ): void => {
    // A numerator kept as a superscript stays apart from the whole number, so
    // its markup is not read.
    if (!isSuperscriptElement($(element), options)) {
      append(target, spacer.gapBefore(element), anonymized);
    }
  };

  const walk = (
    node: cheerio.Cheerio<AnyNode>,
    anonymized: boolean,
  ): Inline[] => {
    const inlines: Inline[] = [];

    node.contents().each((_, child) => {
      if (isText(child)) {
        append(inlines, $(child).text(), anonymized);
        return;
      }

      if (!isTag(child)) {
        return;
      }

      const tag = child.tagName.toLowerCase();
      // isTag() also matches <script>/<style>; never emit their raw text.
      if (isExcludedHtmlTag(tag)) {
        return;
      }

      const anchor = options.pageAnchor?.(child);
      if (anchor !== undefined) {
        // A page label can own the only separator between its neighbours.
        // Preserve its boundary whitespace, but never split a word it bisects.
        const printed = $(child).text();
        const leading = /^\s+/u.exec(printed)?.at(0) ?? "";
        const afterLeading = printed.slice(leading.length);
        const trailing = afterLeading.slice(afterLeading.trimEnd().length);
        append(inlines, leading, anonymized);
        inlines.push(anchor);
        append(inlines, trailing, anonymized);
        return;
      }

      const $child = $(child);
      const childAnon = anonymized || $child.hasClass(ANONYMIZED_CLASS);

      const script = scriptType($child, options);
      const noteHref = options.noteCall?.(child);
      if (noteHref !== undefined) {
        const children = walk($child, childAnon);
        pushEach(
          inlines,
          noteCallInlines({ href: noteHref, children, script }),
        );
        return;
      }

      if (tag === "br") {
        inlines.push({ type: "line-break" });
        spacer.follow("\n");
        return;
      }

      if (options.parseImgAlt && tag === "img") {
        const alt = $child.attr("alt")?.trim();
        if (alt) {
          append(inlines, alt, childAnon);
        }
        return;
      }

      appendFractionGap(inlines, child, anonymized);

      if (options.parseSpanStyle && tag === "span") {
        // Aspose spacer spans carry horizontal space rather than words:
        // tab stops, alignment fills, and the gap between two
        // letter-spaced words. Emit that gap instead of dropping the
        // span; dropping it welds the neighbouring words together and
        // leaves the letter-spacing reassembly to guess a boundary that
        // is no longer in the text. Older conversions sometimes put real
        // words inside these spans, so only whitespace-only spans become
        // a gap. Image alt text counts as words: `.text()` does not see it.
        if (
          inlineStyleIsAsposeSpacer(child) ||
          inlineStyleIsInlineBlock(child)
        ) {
          const innerText = $child.text().trim();
          const carriesAltText =
            options.parseImgAlt === true &&
            $child
              .find("img")
              .toArray()
              .some((img) => ($(img).attr("alt") ?? "").trim() !== "");
          if (!innerText && !carriesAltText) {
            append(inlines, ASPOSE_SPACER_GAP, childAnon);
            return;
          }
        }

        const isBold = inlineStyleIsBold(child);
        const isItalic = inlineStyleIsItalic(child);
        const children = walk($child, childAnon);
        if (children.length === 0) {
          return;
        }

        if (isBold && isItalic) {
          inlines.push({
            type: "bold",
            children: [{ type: "italic", children }],
          });
        } else if (isBold) {
          inlines.push({ type: "bold", children });
        } else if (isItalic) {
          inlines.push({ type: "italic", children });
        } else {
          pushEach(inlines, children);
        }
        return;
      }

      if (script !== undefined) {
        const children = walk($child, childAnon);
        if (children.length > 0) {
          inlines.push({ type: script, children });
        }
        return;
      }

      if (tag === "b" || tag === "strong") {
        const children = walk($child, childAnon);
        if (children.length > 0) {
          inlines.push({ type: "bold", children });
        }
        return;
      }

      if (tag === "i" || tag === "em") {
        const children = walk($child, childAnon);
        if (children.length > 0) {
          inlines.push({ type: "italic", children });
        }
        return;
      }

      if (tag === "a") {
        const rawHref = $child.attr("href");
        const href = options.sanitizeHref
          ? options.sanitizeHref(rawHref ?? "")
          : rawHref;
        const children = walk($child, childAnon);
        if (href && children.length > 0) {
          inlines.push({ type: "link", href, children });
        } else if (children.length > 0) {
          pushEach(inlines, children);
        }
        return;
      }

      if (options.emphasisClasses) {
        const isBold = options.emphasisClasses.bold.some((name) =>
          $child.hasClass(name),
        );
        const isItalic = options.emphasisClasses.italic.some((name) =>
          $child.hasClass(name),
        );
        if (isBold || isItalic) {
          const children = walk($child, childAnon);
          if (children.length === 0) {
            return;
          }
          if (isBold && isItalic) {
            inlines.push({
              type: "bold",
              children: [{ type: "italic", children }],
            });
          } else if (isBold) {
            inlines.push({ type: "bold", children });
          } else {
            inlines.push({ type: "italic", children });
          }
          return;
        }
      }

      // Unwrap presentational wrappers.
      pushEach(inlines, walk($child, childAnon));
    });

    return inlines;
  };

  return walk(el, options.anonymized ?? false);
};

export const inlinesToPlainText = flattenInlineText;

type ForwardWhitespaceState = { atGap: boolean };
type TrailingWhitespaceState = { trimming: boolean };

const canMergePlainText = (
  previous: Inline | undefined,
  next: InlineText,
): previous is InlineText =>
  previous?.type === "text" &&
  previous.kind === undefined &&
  next.kind === undefined &&
  previous.anonymized === next.anonymized;

const appendCollapsedText = (
  out: Inline[],
  node: InlineText,
  state: ForwardWhitespaceState,
): void => {
  if (node.kind === "image") {
    state.atGap = false;
    out.push(node);
    return;
  }
  const spaced = node.text.replace(/\s+/gu, " ");
  const text = state.atGap && spaced.startsWith(" ") ? spaced.slice(1) : spaced;
  if (text === "") {
    return;
  }
  state.atGap = text.endsWith(" ");
  const last = out.at(-1);
  if (canMergePlainText(last, node)) {
    last.text += text;
  } else {
    out.push({ ...node, text });
  }
};

const collapseInlinesForward = (
  nodes: readonly Inline[],
  state: ForwardWhitespaceState,
): Inline[] => {
  const out: Inline[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case "line-break":
        state.atGap = true;
        out.push(node);
        break;
      case "page-anchor":
        out.push(node);
        break;
      case "gap":
        state.atGap = false;
        out.push(node);
        break;
      case "text":
        appendCollapsedText(out, node, state);
        break;
      case "bold":
      case "italic":
      case "underline":
      case "superscript":
      case "subscript":
      case "link":
      case "citation": {
        const children = collapseInlinesForward(node.children, state);
        if (children.length > 0) {
          out.push({ ...node, children });
        }
        break;
      }
      default:
        node satisfies never;
        panic(`Unhandled inline: ${String(node)}`);
    }
  }
  return out;
};

const appendTrimmedText = (
  reversed: Inline[],
  node: InlineText,
  state: TrailingWhitespaceState,
): void => {
  if (node.kind === "image") {
    state.trimming = false;
    reversed.push(node);
    return;
  }
  const text =
    state.trimming && node.text.endsWith(" ")
      ? node.text.slice(0, -1)
      : node.text;
  if (text === "") {
    return;
  }
  state.trimming = false;
  reversed.push(text === node.text ? node : { ...node, text });
};

const trimInlinesTrailing = (
  nodes: readonly Inline[],
  state: TrailingWhitespaceState,
): Inline[] => {
  const reversed: Inline[] = [];
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node === undefined) {
      continue;
    }
    switch (node.type) {
      case "line-break":
        state.trimming = true;
        reversed.push(node);
        break;
      case "page-anchor":
        reversed.push(node);
        break;
      case "gap":
        state.trimming = false;
        reversed.push(node);
        break;
      case "text":
        appendTrimmedText(reversed, node, state);
        break;
      case "bold":
      case "italic":
      case "underline":
      case "superscript":
      case "subscript":
      case "link":
      case "citation": {
        const children = trimInlinesTrailing(node.children, state);
        if (children.length > 0) {
          reversed.push({ ...node, children });
        }
        break;
      }
      default:
        node satisfies never;
        panic(`Unhandled inline: ${String(node)}`);
    }
  }
  return reversed.toReversed();
};

/**
 * Collapse whitespace runs across an inline tree and trim only the two outer
 * ends of the run (and spaces directly beside explicit line breaks), never
 * inside formatting wrappers.
 *
 * A run of spaces across an inline edge becomes one space and stays where it
 * first appears in the source tree; an inline wrapper that holds only spaces
 * between two words keeps one space so the words stay apart.
 */
export const normalizeInlines = (inlines: readonly Inline[]): Inline[] =>
  trimInlinesTrailing(collapseInlinesForward(inlines, { atGap: true }), {
    trimming: true,
  });

/**
 * Strip a leading run of presentational page furniture, matched by `pattern`
 * against the chunk's own plain text.
 *
 * Aspose glues a page's running header onto the first paragraph of that
 * page's body, so a chunk that *starts* with furniture usually carries body
 * text behind it. Peeling the prefix and letting the caller judge the
 * remainder keeps that text, where testing the whole chunk against the same
 * pattern and dropping it loses the page. `pattern` is matched from the first
 * non-whitespace character, so it anchors with `^` and needs no allowance for
 * the leading whitespace an inline walk may leave.
 */
export const stripFurniturePrefix = (
  inlines: readonly Inline[],
  pattern: RegExp,
): Inline[] => {
  const text = plainTextOf(inlines);
  const lead = text.length - text.trimStart().length;
  const match = pattern.exec(text.slice(lead))?.at(0);

  return match === undefined || match.length === 0
    ? [...inlines]
    : stripInlinePrefix(inlines, lead + match.length);
};
