// parser-output-unchanged: document queries filter one iterative element walk instead of walking from the root per selector; they select the same elements in the same order.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: Map and own-property refactor preserves identical runtime output
// parser-output-unchanged: a source policy reads paragraph input as it reads element text; paragraph callers without a policy are unchanged.
// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
// parser-output-unchanged: Aspose writes `-aw-headerfooter-type` only as a nonempty declaration, which the former substring selector and the declaration read select alike.
// parser-output-unchanged: delegates validation text to the shared owner with the same raw digits, text-node newlines, space breaks and zero-width page anchors.
// parser-output-unchanged: Opt-in publisher-fragment comparison changes retention diagnostics only; parser output and default comparisons are unchanged.
// parser-output-unchanged: hyphenatedLineBreaks is a new option no parser passes; every existing verdict is computed exactly as before.
// parser-output-unchanged: Non-CourtListener callers omit sourcePolicy; their original default expressions and detectors are retained, with baseline fixture diagnostics locked by validate-ast-defaults.test.ts.
// parser-output-unchanged: Validation work counters are diagnostics only; parsed records are unchanged.
// parser-output-unchanged: Callers may reuse their already-parsed document; reference extraction, validation diagnostics, and stored parser output are unchanged.
// parser-output-unchanged: Paragraph input is a new optional entry point used only by cz-us; the HTML path and its results are unchanged for every other caller.
// parser-output-unchanged: Text helpers are exported under descriptive names for the verdict golden and profiling script; their bodies and validation results are unchanged.
// parser-output-unchanged: Word boundaries between the paragraphs of a table cell and soft hyphens in the reference text change validation diagnostics only; parsed records are unchanged.
/**
 * AST sanity checker.
 *
 * The ingestion pipeline compares parsed blocks with an independent
 * projection of stored publisher text. The oracle classifies content loss,
 * structural anomalies and formatting issues; the caller reports the verdict.
 */

import { panic } from "better-result";

import { inlineStyleDeclaresProperty } from "@stll/case-law-parsers/inline-style";
import { markupResidueIn } from "@stll/case-law-parsers/markup-residue";
import type { MarkupResidue } from "@stll/case-law-parsers/markup-residue";
// parser-output-unchanged: publisher breaks go through the shared break owner, which yields the text or DOM the hand-written copy did.
import {
  PUBLISHER_BREAK,
  replacePublisherBreaks,
} from "@stll/case-law-parsers/publisher-cell-text";
import { visibleHtmlText } from "@stll/case-law-parsers/visible-html-text";
import { pushEach } from "@stll/collections";
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import {
  type AnyNode,
  type Element,
  hasChildren,
  isTag,
} from "@stll/html/nodes";
// parser-output-unchanged: imports the document AST from its package owner
import type { Block, Inline } from "@stll/legal-ast/document-ast";
import { flattenInlineText } from "@stll/legal-ast/inline";
import { BRACKET_PARAGRAPH_MARKER_WORD_RE } from "@stll/legal-ast/printed-paragraph-labels";

// parser-output-unchanged: delegates logging through the host-registered parser logger sink.
import { getParserLogger } from "./parser-logger";

// ── Types ──────────────────────────────────────────────────

type Issue = {
  code: string;
  message: string;
  severity: "error" | "warning";
};

export type ValidationResult = {
  ok: boolean;
  issues: Issue[];
  stats: {
    originalLength: number;
    astLength: number;
    retainedPct: number;
    blockCount: number;
    missingWords: string[];
    boundaryWhitespaceWords: string[];
    blockTypeCounts: Record<string, number>;
    /** Blocks with suspiciously short text (< 5 chars). */
    tinyBlocks: number;
    /** Blocks with very long text (> 5000 chars). */
    hugeBlocks: number;
    /** Consecutive duplicate plainText blocks. */
    duplicateBlocks: number;
    /** Blocks whose text still carries the source's own markup. */
    markupResidue: BlockMarkupResidue[];
    /**
     * Deterministic work done collecting the source text: subtree text
     * computations, the characters they produced, and ancestor checks. All
     * grow linearly with a flat document; a cache or traversal regression
     * makes them grow faster (characters catch a wrapper's text being
     * recomputed for every child).
     */
    work: {
      textComputations: number;
      textCharacters: number;
      ancestorChecks: number;
    };
  };
};

/** Source text accepted by validation without requiring structured parsers to serialize HTML. */
export type ValidationSource =
  string | { type: "paragraphs"; paragraphs: readonly string[] };

/** Explicit publisher policy; other sources keep the shared validation semantics. */
export type ValidationSourcePolicy = {
  source: "courtlistener";
  projectSourceText: (text: string) => string;
  projectInlineText: (inlines: readonly Inline[]) => string;
  markupResidueIn: (text: string) => MarkupResidue | undefined;
};

/** One source paragraph or element's text as validation compares it. */
const sourceTextOf = (
  text: string,
  policy: ValidationSourcePolicy | undefined,
): string =>
  (policy ? policy.projectSourceText(text) : text).replace(/\s+/gu, " ").trim();

/** Source markup found in one block, named by the anchor that holds it. */
type BlockMarkupResidue = MarkupResidue & { anchorId: string };

// ── Helpers ────────────────────────────────────────────────

export const normalizeValidationText = (text: string): string =>
  text
    // A soft hyphen prints nothing; a parser that drops it loses no word.
    .replace(/­/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/\u00a0/gu, " ")
    .trim()
    .toLowerCase();

const SKIP_WORDS = new Set([
  "[obrázek]",
  "obrázek",
  "česká",
  "republika",
  "jménem",
  "republiky",
  "pokračování",
]);

// Any Unicode letter, not an enumerated alphabet. This was a Latin
// list covering Czech, Polish, Slovak and German, which trimmed every
// Greek and Cyrillic word to nothing: such words then dropped out of
// both the source and the AST word set, so MISSING_WORDS could never
// fire for those languages. The CJEU corpus is published in all of
// them, and a completeness check that is silent for a script is worse
// than no check, because it reads as a pass.
const LETTER = /\p{L}/u;
const trimNonLetters = (word: string): string => {
  let start = 0;
  let end = word.length;

  while (start < end && !LETTER.test(word.charAt(start))) {
    start += 1;
  }
  while (end > start && !LETTER.test(word.charAt(end - 1))) {
    end -= 1;
  }

  return word.slice(start, end);
};

// A decorative marker sits flush against its neighbour in some source
// HTML ("[OBRÁZEK]ČESKÁ", "[OBRÁZEK][OBRÁZEK]"). Deleting the brackets
// alone fuses the marker to that neighbour, and the fused token
// ("obrázekčeská") matches no SKIP_WORDS entry, so a marker the AST is
// right to drop is reported missing. Same failure as the <br> gluing
// handled in validateAst: make the boundary a separator. Only a group
// whose content is itself skippable becomes one, because anonymization
// markers are mid-word ("[o]rganizace") and must stay joined.
//
// Scanned rather than matched with `/\[([^\]]*)\]/gu`: that literal is
// super-linear under scslre (the `super-linear-regexes` ratchet is at 0
// and stays there), and a court document is exactly the oversized input
// that turns the backtracking into blocking CPU. Both indexOf cursors
// only ever advance, so this is one pass over the text.
export const separateValidationSkipMarkers = (text: string): string => {
  let separated = "";
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf("[", index);
    const close = open === -1 ? -1 : text.indexOf("]", open + 1);
    if (close === -1) {
      return separated + text.slice(index);
    }
    const marker = trimNonLetters(text.slice(open + 1, close).toLowerCase());
    separated +=
      text.slice(index, open) +
      (SKIP_WORDS.has(marker) ? " " : text.slice(open, close + 1));
    index = close + 1;
  }
  return separated;
};

// What counts as a missing-word candidate: long enough to be meaningful,
// not a bare number, not a skip word. Shared so extractWords and the
// missing-word check judge a peeled remainder by the same rule; a short
// or numeric remainder is not a meaningful word, so a marker glued to one
// ("OBRÁZEKje") is not a lost word.
const isMeaningfulWord = (clean: string): boolean =>
  clean.length >= 3 && !/^\d+$/u.test(clean) && !SKIP_WORDS.has(clean);

const validationWord = (token: string): string =>
  trimNonLetters(token.replace(/[[\]]/gu, "").toLowerCase());

export const extractValidationWords = (text: string): Set<string> => {
  const words = new Set<string>();
  for (const w of separateValidationSkipMarkers(text).split(/\s+/u)) {
    // Strip brackets first (anonymization markers like
    // "[o]rganizace" or "[OBRÁZEK]"), then trim remaining
    // non-letter chars from edges.
    const clean = validationWord(w);
    if (
      isMeaningfulWord(clean) &&
      !BRACKET_PARAGRAPH_MARKER_WORD_RE.test(w.toLowerCase())
    ) {
      words.add(clean);
    }
  }
  return words;
};

/** Bound recovery work even when a publisher splits every letter. */
const MAX_WORD_BOUNDARY_FRAGMENTS = 64;

type WordTrie = { children: Map<string, WordTrie>; terminal: boolean };

type PublisherComparisonOptions = {
  source: string;
  astText: string;
  options: { wordBoundaries?: "exact" | "publisher-fragments" } | undefined;
};

/** An AST occurrence belongs to exact source words before it can vouch for fragments. */
const publisherComparisonWords = ({
  source,
  astText,
  options,
}: PublisherComparisonOptions): Set<string> | undefined => {
  if (options?.wordBoundaries !== "publisher-fragments") {
    return undefined;
  }
  const counts = new Map<string, number>();
  for (const token of separateValidationSkipMarkers(astText).split(/\s+/u)) {
    const word = validationWord(token);
    if (isMeaningfulWord(word)) {
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  const fragments = separateValidationSkipMarkers(source)
    .split(/\s+/u)
    .map((raw) => ({ raw, word: validationWord(raw) }));
  for (const { word } of fragments) {
    const count = counts.get(word);
    if (count !== undefined && count > 0) {
      counts.set(word, count - 1);
    }
  }
  const root: WordTrie = { children: new Map(), terminal: false };
  for (const [word, count] of counts) {
    if (count === 0) {
      continue;
    }
    let node = root;
    for (const letter of word) {
      let child = node.children.get(letter);
      if (child === undefined) {
        child = { children: new Map(), terminal: false };
        node.children.set(letter, child);
      }
      node = child;
    }
    node.terminal = true;
  }
  const comparison: string[] = [];
  for (let start = 0; start < fragments.length;) {
    let node: WordTrie | undefined = root;
    let joined = "";
    let match: { end: number; word: string } | undefined;
    for (
      let end = start;
      end < Math.min(fragments.length, start + MAX_WORD_BOUNDARY_FRAGMENTS);
      end += 1
    ) {
      const fragment = fragments[end];
      if (fragment === undefined || fragment.word.length === 0) {
        break;
      }
      joined += fragment.word;
      for (const letter of fragment.word) {
        node = node.children.get(letter);
        if (node === undefined) {
          break;
        }
      }
      if (node === undefined) {
        break;
      }
      if (
        end > start &&
        node.terminal &&
        (counts.get(joined) ??
          panic("A terminal word must have an occurrence count")) > 0
      ) {
        match = { end, word: joined };
      }
      // Punctuation can close the word, but cannot be erased between fragments.
      if (!/^\p{L}+$/u.test(fragment.raw)) {
        break;
      }
    }
    if (match === undefined) {
      const fragment =
        fragments[start] ?? panic("A source position must have a token");
      comparison.push(fragment.word);
      start += 1;
      continue;
    }
    comparison.push(match.word);
    counts.set(
      match.word,
      (counts.get(match.word) ??
        panic("A matched word must have an occurrence count")) - 1,
    );
    start = match.end + 1;
  }
  return extractValidationWords(comparison.join(" "));
};

// NSS renders decorative figures with the alt text "obrázek" (Czech for
// "image"). When one sits flush against its neighbour — as bracketless
// text, or across an inline-element boundary that cheerio's .text()
// concatenates with no space ("<span>Obrázek</span>Česká" →
// "ObrázekČeská") — there is no bracket for separateSkipMarkers to split
// on, so the fused token ("obrázekčeská") matches no AST word and no
// SKIP_WORDS entry and reads as missing. Peeling leading markers recovers
// the real remainder; the caller keeps a word only when that remainder is
// itself unaccounted for, so peeling can clear a phantom but never hides
// genuine loss.
const DECORATIVE_MARKERS = ["obrázek"];
const peelDecorativeMarkers = (word: string): string => {
  let peeled = word;
  let changed = true;
  while (changed) {
    changed = false;
    for (const marker of DECORATIVE_MARKERS) {
      if (peeled.length > marker.length && peeled.startsWith(marker)) {
        peeled = peeled.slice(marker.length);
        changed = true;
      }
    }
  }
  return peeled;
};

// Whether the source's extracted text is nothing but the publisher's own
// decorative furniture — a scan published as [OBRÁZEK] placeholders, the NSS
// emblem and its "ČESKÁ REPUBLIKA / JMÉNEM REPUBLIKY" header. Such a source
// has nothing for an AST to lose, so a retention ratio over its characters
// reports total loss against a faithful parse.
//
// Deliberately narrower than `isMeaningfulWord`, which also drops bare
// numbers and one- or two-letter tokens: those are content a decision can
// lose (awarded amounts, dates, a docket's parts, a roman-numbered ruling
// item), so reusing the missing-word filter here would silence real loss on a
// source whose text is entirely numeric. Only a token that peels away to
// nothing, or to a skip word, counts as decoration.
const CONTENT_CHAR = /[\p{L}\p{N}]/u;
export const validationTextHoldsOnlyDecoration = (text: string): boolean =>
  separateValidationSkipMarkers(text)
    .split(/\s+/u)
    .every((word) => {
      const bare = word.replace(/[[\]]/gu, "").toLowerCase();
      if (!CONTENT_CHAR.test(bare) || SKIP_WORDS.has(bare)) {
        return true;
      }
      const peeled = peelDecorativeMarkers(bare);
      return peeled === "" || SKIP_WORDS.has(peeled);
    });

/** Elements whose text the reference extraction reads. */
const CONTENT_TAGS = ["p", "li", "td", "th", "div"] as const;
const CONTENT_SELECTOR = CONTENT_TAGS.join(", ");
const isContentTag = (name: string): boolean =>
  CONTENT_TAGS.some((tag) => tag === name);

/**
 * Whether any descendant is a content element. A walk rather than
 * `:has()`: css-select answers `:has()` by recursing once per nesting
 * level, which overflows the stack on deeply nested inline markup.
 */
const hasContentDescendant = (nodes: readonly AnyNode[]): boolean => {
  const pending = [...nodes];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (!isTag(node)) {
      continue;
    }
    if (isContentTag(node.name)) {
      return true;
    }
    for (const child of node.children) {
      pending.push(child);
    }
  }
  return false;
};

/** Flatten inline nodes to text (line-break → space). */
export const validationInlineText = (inlines: readonly Inline[]): string =>
  flattenInlineText(inlines, "validation");

export const collapseValidationWhitespace = (text: string): string =>
  text.replace(/\s+/gu, " ").trim();

/** Issue code for source markup found in a block's text. */
const MARKUP_RESIDUE = "MARKUP_RESIDUE";
const BOUNDARY_WHITESPACE = "BOUNDARY_WHITESPACE";

// ── Validator ──────────────────────────────────────────────

/**
 * Every element of the document, in document order. Queries filter this list:
 * a selector run from the root shifts a stack as deep as the markup at every
 * node, which is quadratic on deeply nested markup.
 */
const elementsOf = ($: cheerio.CheerioAPI): Element[] => {
  const elements: Element[] = [];
  const pending: AnyNode[] = $.root().toArray();
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (isTag(node)) {
      elements.push(node);
    }
    if (hasChildren(node)) {
      pushEach(pending, node.children.toReversed());
    }
  }
  return elements;
};

/**
 * Rejoin words broken at a line end. A hyphen the word really holds and the
 * next line repeats ("polsko- -niemiecki") is kept once; a break continued
 * by a lowercase letter ("rozpo- znaniu") loses it. Applied to both sides of
 * the comparison, so it only ever adds a reading of the same text.
 */
const rejoinLineBreakHyphenation = (text: string): string =>
  text
    .replace(/(\p{L})-\s+-(\p{L})/gu, "$1-$2")
    .replace(/(\p{L})-\s*(\p{Ll})/gu, "$1$2");

type WordComparisonTextOptions = {
  source: string;
  suggested: string | undefined;
};

const wordComparisonSource = ({
  source,
  suggested,
}: WordComparisonTextOptions): string => {
  if (suggested === undefined) {
    return source;
  }
  const normalized = normalizeValidationText(suggested);
  return normalized.replace(/\s+/gu, "") === source.replace(/\s+/gu, "")
    ? normalized
    : source;
};

export const validateAst = (
  source: ValidationSource,
  blocks: Block[],
  options?: {
    minRetainedPct?: number;
    maxMissingWords?: number;
    /** Source words with explicit inline breaks; never used for retention. */
    wordComparisonText?: string;
    /** Fragmented publisher typography may join only into complete AST words. */
    wordBoundaries?: "exact" | "publisher-fragments";
    /**
     * The source keeps words a typesetter broke at a line end (a PDF line
     * ending "rozpo-" before one starting "znaniu"). A parser may faithfully
     * rejoin such a word or keep the break, so words are compared with the
     * breaks rejoined on the source side and either form accepted on the
     * AST side. Retention ratios are measured on the text as it stands.
     */
    hyphenatedLineBreaks?: boolean;
    sourcePolicy?: ValidationSourcePolicy;
    /** Already-parsed source document; subtree sources must omit this. */
    document?: cheerio.CheerioAPI;
  },
): ValidationResult => {
  const { minRetainedPct = 90, maxMissingWords = 15 } = options ?? {};

  const issues: Issue[] = [];

  // ── 1. Content completeness ────────────────────────────

  const seen = new Set<string>();
  const originalParts: string[] = [];
  const work = { textComputations: 0, textCharacters: 0, ancestorChecks: 0 };

  if (typeof source !== "string") {
    for (const paragraph of source.paragraphs) {
      const text = sourceTextOf(paragraph, options?.sourcePolicy);
      if (!text) {
        continue;
      }
      work.textComputations += 1;
      work.textCharacters += text.length;
      if (!seen.has(text)) {
        seen.add(text);
        originalParts.push(text);
      }
    }
  } else {
    const $ = options?.document ?? load(source);
    $(elementsOf($))
      .filter("div")
      .filter((_, el) =>
        inlineStyleDeclaresProperty(el, "-aw-headerfooter-type"),
      )
      .remove();
    // <br> is a word boundary in the rendered document, but cheerio's
    // .text() drops it outright, gluing adjacent words ("wraz<br/>z" →
    // "wrazz") and producing phantom MISSING_WORDS reports against a
    // correct AST. Make it a space before extracting reference text.
    replacePublisherBreaks($.root(), PUBLISHER_BREAK.SPACE);
    // The paragraphs of a table cell are read as the cell's text, and the
    // same gluing applies at their boundaries ("U. H.</p><p>doručovací").
    const $elements = $(elementsOf($));
    $elements.filter("td :is(p, li, div), th :is(p, li, div)").after(" ");

    // Extract text from content elements, but skip nested
    // elements whose text is already included by a parent
    // (e.g., <td> inside <td> in NALUS HTML).
    // Stringifying a node visits its whole subtree, and the ancestor check
    // below runs it for every ancestor of every content element — quadratic
    // on flat many-paragraph documents. Each node's normalized text is
    // computed once and reused.
    const normalizedTextCache = new WeakMap<object, string>();
    const normalizedText = (el: Parameters<typeof $>[0] & object): string => {
      const cached = normalizedTextCache.get(el);
      if (cached !== undefined) {
        return cached;
      }
      work.textComputations += 1;
      const sourceText = visibleHtmlText($(el));
      const value = sourceTextOf(sourceText, options?.sourcePolicy);
      work.textCharacters += value.length;
      normalizedTextCache.set(el, value);
      return value;
    };
    // Filtered from the document's elements, never as `.find()` on a node: cheerio
    // dedupes a `.find()` context of N children pairwise, which is quadratic on
    // a body or wrapper holding tens of thousands of paragraphs.
    $elements.filter(`body :is(${CONTENT_SELECTOR})`).each((_, el) => {
      const $el = $(el);

      // Skip <div> wrappers that contain child content
      // elements — those children are matched separately.
      if (el.name === "div" && hasContentDescendant(el.children)) {
        return;
      }

      // Skip if any ancestor in our selector already captured this
      // text. Checking every ancestor rather than just the nearest one
      // matters for sources that nest content two or more levels deep
      // (Cellar quotes legislation as a table inside the cell of the
      // numbered paragraph that introduces it): with only the nearest
      // ancestor checked, the inner text is counted once inside the
      // outer cell and again on its own, and the inflated original
      // length reads as content loss in an otherwise complete AST.
      const capturedByAncestor = $el
        .parents(CONTENT_SELECTOR)
        .toArray()
        .some((ancestor) => {
          work.ancestorChecks += 1;
          return seen.has(normalizedText(ancestor));
        });
      if (capturedByAncestor) {
        return;
      }
      const text = normalizedText(el);
      if (text && !seen.has(text)) {
        seen.add(text);
        originalParts.push(text);
      }
    });

    // Also collect <img> alt text (some courts embed
    // meaningful text in alt attributes).
    $elements.filter("body img[alt]").each((_, el) => {
      const alt = $(el).attr("alt")?.trim();
      if (alt && !seen.has(alt)) {
        seen.add(alt);
        originalParts.push(alt);
      }
    });
  }

  const originalText = normalizeValidationText(originalParts.join(" "));

  const astText = normalizeValidationText(
    blocks.flatMap((b) => (b.plainText ? [b.plainText] : [])).join(" "),
  );

  const hyphenated = options?.hyphenatedLineBreaks === true;
  const originalWords = extractValidationWords(
    hyphenated ? rejoinLineBreakHyphenation(originalText) : originalText,
  );
  const astWords = hyphenated
    ? new Set([
        ...extractValidationWords(astText),
        ...extractValidationWords(rejoinLineBreakHyphenation(astText)),
      ])
    : extractValidationWords(astText);

  const sourceHasContent = !validationTextHoldsOnlyDecoration(originalText);

  const retainedPct = sourceHasContent
    ? (astText.length / originalText.length) * 100
    : 100;

  // A decorative marker fused to its neighbour must not read as missing
  // when the peeled remainder is accounted for. It is accounted for when
  // it is present in the AST, or when it is not a meaningful word in its
  // own right (a skip word, or too short/numeric to count) — judged by
  // the same rule extractWords applies. Peeling only ever clears a
  // phantom: a genuinely absent meaningful word keeps a remainder that is
  // meaningful and not in the AST, so real loss is still reported.
  const missingFrom = (words: Set<string>): string[] =>
    [...words].filter((w) => {
      if (astWords.has(w)) {
        return false;
      }
      const peeled = peelDecorativeMarkers(w);
      return isMeaningfulWord(peeled) && !astWords.has(peeled);
    });
  // A comparison view that changes anything but whitespace is ignored, so the
  // check falls back to the source words and a real loss stays visible.
  const comparisonText = wordComparisonSource({
    source: originalText,
    suggested: options?.wordComparisonText,
  });
  const publisherWords = publisherComparisonWords({
    source: comparisonText,
    astText,
    options,
  });
  const comparisonWords =
    publisherWords ??
    (comparisonText === originalText
      ? originalWords
      : extractValidationWords(comparisonText));
  const missingWords = missingFrom(comparisonWords);
  const boundaryWhitespaceWords =
    comparisonWords === originalWords
      ? []
      : missingFrom(originalWords).filter((word) => !comparisonWords.has(word));

  if (retainedPct < minRetainedPct) {
    issues.push({
      code: "CONTENT_LOSS",
      message:
        `Only ${retainedPct.toFixed(1)}% of text retained ` +
        `(threshold: ${minRetainedPct}%)`,
      severity: "error",
    });
  }

  if (missingWords.length > maxMissingWords) {
    issues.push({
      code: "MISSING_WORDS",
      message: `${missingWords.length} meaningful words missing: ${missingWords.slice(0, 10).join(", ")}`,
      severity: "error",
    });
  }

  if (boundaryWhitespaceWords.length > 0) {
    issues.push({
      code: BOUNDARY_WHITESPACE,
      message: `${boundaryWhitespaceWords.length} source words cross an inline break`,
      severity: "warning",
    });
  }

  // ── 2. Structural checks ──────────────────────────────

  if (blocks.length === 0) {
    // No blocks is loss only when there was something to lose. A source
    // carrying nothing but decoration is represented faithfully by no blocks,
    // and `retainedPct` reads 100 for it; calling that an error reports
    // content loss against a document whose emptiness the pipeline
    // separately reports as `decision_empty`, sending whoever sweeps these
    // logs after a parser bug that is not there. It stays an issue, so the
    // parse still surfaces as structurally degraded.
    issues.push({
      code: "EMPTY_AST",
      message: "AST has no blocks",
      severity: sourceHasContent ? "error" : "warning",
    });
  }

  // Block type distribution
  const typeCountEntries = new Map<string, number>();
  for (const b of blocks) {
    const key =
      b.type === "paragraph" && b.role !== undefined
        ? `paragraph-${b.role}`
        : b.type;
    typeCountEntries.set(key, (typeCountEntries.get(key) ?? 0) + 1);
  }
  const typeCounts: Record<string, number> =
    Object.fromEntries(typeCountEntries);

  // Must have at least one heading
  const headingCount = blocks.filter((b) => b.type === "heading").length;
  if (headingCount === 0) {
    issues.push({
      code: "NO_HEADINGS",
      message: "AST has no heading blocks",
      severity: "warning",
    });
  }

  // ── 3. Block-level anomalies ──────────────────────────

  let tinyBlocks = 0;
  let hugeBlocks = 0;
  let duplicateBlocks = 0;
  let prevText = "";
  const markupResidue: BlockMarkupResidue[] = [];

  for (const block of blocks) {
    const text = block.plainText.trim();

    // Source markup that survived into the text. Completeness class, like
    // CONTENT_LOSS: the reader prints it, search indexes it and the model
    // is prompted with it, and none of them can tell it from the court's
    // words. It also inflates the retention ratio, so a parse carrying
    // residue is the one whose CONTENT_LOSS reading cannot be trusted.
    const residue = options?.sourcePolicy
      ? options.sourcePolicy.markupResidueIn(text)
      : markupResidueIn(text);
    if (residue) {
      markupResidue.push({ ...residue, anchorId: block.anchorId });
    }

    // Tiny blocks. A heading is legitimately short, and an image's text
    // is its alt text — a figure with a two-word label is not a parse
    // that lost the paragraph around it.
    if (
      text.length > 0 &&
      text.length < 5 &&
      block.type !== "heading" &&
      block.type !== "image"
    ) {
      tinyBlocks++;
    }

    // Huge blocks
    if (text.length > 5000) {
      hugeBlocks++;
    }

    // Consecutive duplicates
    if (text === prevText && text.length > 10) {
      duplicateBlocks++;
    }
    prevText = text;

    // ── 4. Inline-plainText consistency ─────────────────

    if (block.type === "heading" || block.type === "paragraph") {
      // Parsers normalize plainText while inlines keep source spacing;
      // compare whitespace-collapsed forms so padding never flags.
      const inlineLen = (
        options?.sourcePolicy
          ? options.sourcePolicy.projectInlineText(block.inlines)
          : collapseValidationWhitespace(validationInlineText(block.inlines))
      ).length;
      const plainLen = collapseValidationWhitespace(block.plainText).length;
      // Allow some tolerance for whitespace differences
      if (
        Math.abs(inlineLen - plainLen) > 5 &&
        Math.abs(inlineLen - plainLen) > plainLen * 0.05
      ) {
        issues.push({
          code: "INLINE_PLAINTEXT_MISMATCH",
          message:
            `Block "${text.slice(0, 40)}..." inline length ` +
            `(${inlineLen}) != plainText length (${plainLen})`,
          severity: "warning",
        });
      }
    }
  }

  if (tinyBlocks > blocks.length * 0.3) {
    issues.push({
      code: "TOO_MANY_TINY_BLOCKS",
      message:
        `${tinyBlocks}/${blocks.length} blocks have < 5 chars ` +
        `(${((tinyBlocks / blocks.length) * 100).toFixed(0)}%)`,
      severity: "warning",
    });
  }

  if (hugeBlocks > 0) {
    issues.push({
      code: "HUGE_BLOCKS",
      message: `${hugeBlocks} blocks exceed 5000 chars`,
      severity: "warning",
    });
  }

  if (duplicateBlocks > 0) {
    issues.push({
      code: "DUPLICATE_BLOCKS",
      message: `${duplicateBlocks} consecutive duplicate blocks`,
      severity: "warning",
    });
  }

  const firstResidue = markupResidue.at(0);
  if (firstResidue) {
    issues.push({
      code: MARKUP_RESIDUE,
      message:
        `${markupResidue.length} block(s) carry source markup ` +
        `(${firstResidue.reason} at ${firstResidue.anchorId}): ${firstResidue.excerpt}`,
      severity: "error",
    });
  }

  const hasErrors = issues.some((i) => i.severity === "error");

  return {
    ok: !hasErrors,
    issues,
    stats: {
      originalLength: originalText.length,
      astLength: astText.length,
      retainedPct: Math.round(retainedPct * 10) / 10,
      blockCount: blocks.length,
      missingWords,
      boundaryWhitespaceWords,
      blockTypeCounts: typeCounts,
      tinyBlocks,
      hugeBlocks,
      duplicateBlocks,
      markupResidue,
      work,
    },
  };
};

/**
 * Identity of the document being validated.
 *
 * A case number alone does not identify a document: courts that
 * publish in several languages emit one variant per language under the
 * same number, and a case can carry both a judgment and an Advocate
 * General's opinion. Anything acting on these logs — a person or an
 * agent sweeping for bad parses — needs enough here to fetch the exact
 * document back.
 */
export type ValidationSubject = {
  /** Adapter key, e.g. "eu-ecj". */
  parser: string;
  caseNumber: string;
  language?: string | undefined;
  /** Where this exact document can be re-fetched. */
  url?: string | undefined;
};

/**
 * Log event emitted when source text did not survive into the AST.
 * Reported at ERROR: the text is unrecoverable from the stored
 * decision, and neither the reader nor the AI pipeline can tell.
 */
export const AST_CONTENT_LOST = "case_law.ingestion.ast_content_lost";

/**
 * Log event emitted when a block's text still carries the source's own
 * markup — RTF control words, a tag, an entity, a binary payload. Reported
 * at ERROR and swept per source: the text is wrong in the corpus, and
 * `sourceRaw` is what a fixed parser re-reads.
 */
export const AST_MARKUP_RESIDUE = "case_law.ingestion.ast_markup_residue";

/**
 * Log event emitted when the text is all present but its structure is
 * wrong or missing. Reported at WARN: degraded, not incorrect.
 */
export const AST_STRUCTURE_DEGRADED =
  "case_law.ingestion.ast_structure_degraded";

/** The source oracle joins words across a rendered inline break. */
export const AST_BOUNDARY_WHITESPACE =
  "case_law.ingestion.ast_boundary_whitespace";

/**
 * Log event emitted when a decision is stored with neither text nor an
 * AST. Reported at ERROR: nothing about the decision is readable, and
 * a source that starts doing this emits no other signal, because its
 * parser never runs.
 */
export const DECISION_EMPTY = "case_law.ingestion.decision_empty";

/**
 * Log event emitted when a decision is stored with text but no AST —
 * the unstructured-wall-of-text state. Reported at WARN.
 */
export const AST_MISSING = "case_law.ingestion.ast_missing";

/**
 * What a stored decision reports about itself, before any parser
 * result is considered.
 *
 * Kept as a pure function rather than inline branching in the pipeline
 * because this is the signal an operator or agent sweeps for; a change
 * that silently downgrades it would otherwise be invisible, and the
 * one place it must not be invisible is here.
 */
export type StoredDecisionSignal =
  | { event: typeof DECISION_EMPTY; level: "error" }
  | { event: typeof AST_MISSING; level: "warn" };

export const storedDecisionSignal = (stored: {
  hasFulltext: boolean;
  astBlocks: number;
}): StoredDecisionSignal | undefined => {
  if (stored.astBlocks > 0) {
    return undefined;
  }
  return stored.hasFulltext
    ? { event: AST_MISSING, level: "warn" }
    : { event: DECISION_EMPTY, level: "error" };
};

/**
 * Validate, then log the outcome under a severity that reflects what
 * kind of failure it is. Returns the result for callers that want to
 * assert on it.
 */
export type ValidationSignal =
  | { event: typeof AST_MARKUP_RESIDUE; level: "error" }
  | { event: typeof AST_CONTENT_LOST; level: "error" }
  | { event: typeof AST_STRUCTURE_DEGRADED; level: "warn" };

/**
 * Map a validation outcome onto the event an operator sweeps for.
 * Pure, and tested as such: this mapping is the whole value of the
 * signal, and a change that quietly turns loss into a warning would
 * otherwise show up only as an absence in a log search.
 */
export const validationSignal = (
  result: Pick<ValidationResult, "ok" | "issues">,
): ValidationSignal | undefined => {
  const issues = result.issues.filter(
    (issue) => issue.code !== BOUNDARY_WHITESPACE,
  );
  if (issues.length === 0) {
    return undefined;
  }
  // Residue outranks content loss, and the log line carries every code
  // either way: retention is measured over text that includes the markup,
  // so it reads high while the document is wrong. Fixing the parser and
  // re-parsing from sourceRaw is the action for both.
  if (issues.some((issue) => issue.code === MARKUP_RESIDUE)) {
    return { event: AST_MARKUP_RESIDUE, level: "error" };
  }
  return result.ok
    ? { event: AST_STRUCTURE_DEGRADED, level: "warn" }
    : { event: AST_CONTENT_LOST, level: "error" };
};

export const validateAndLog = (
  subject: ValidationSubject,
  source: ValidationSource,
  blocks: Block[],
  options?: Parameters<typeof validateAst>[2],
): ValidationResult => {
  const result = validateAst(source, blocks, options);
  const subjectFields = {
    parser: subject.parser,
    caseNumber: subject.caseNumber,
    ...(subject.language === undefined ? {} : { language: subject.language }),
    ...(subject.url === undefined ? {} : { url: subject.url }),
  };
  if (result.stats.boundaryWhitespaceWords.length > 0) {
    getParserLogger()?.warn(AST_BOUNDARY_WHITESPACE, {
      ...subjectFields,
      codes: BOUNDARY_WHITESPACE,
      boundaryWordCount: result.stats.boundaryWhitespaceWords.length,
      boundaryWords: result.stats.boundaryWhitespaceWords
        .slice(0, 25)
        .join(", "),
    });
  }
  const signal = validationSignal(result);
  if (!signal) {
    return result;
  }

  // Court decisions are public documents; log full diagnostics so a
  // failure is actionable straight from the log line, without
  // re-fetching and re-parsing the source.
  const common = {
    ...subjectFields,
    codes: result.issues
      .filter((issue) => issue.code !== BOUNDARY_WHITESPACE)
      .map((issue) => issue.code)
      .join(","),
    issues: result.issues
      .filter((issue) => issue.code !== BOUNDARY_WHITESPACE)
      .map((issue) => `${issue.code}: ${issue.message}`)
      .join("; "),
    blockCount: result.stats.blockCount,
  };

  if (signal.level === "warn") {
    getParserLogger()?.warn(signal.event, common);
    return result;
  }

  const residue = result.stats.markupResidue.at(0);
  getParserLogger()?.error(signal.event, {
    ...common,
    ...(residue === undefined
      ? {}
      : {
          residueRule: residue.rule,
          residueAnchorId: residue.anchorId,
          residueExcerpt: residue.excerpt,
          residueBlocks: result.stats.markupResidue.length,
        }),
    retainedPct: result.stats.retainedPct,
    missingWordCount: result.stats.missingWords.length,
    missingWords: result.stats.missingWords.slice(0, 25).join(", "),
  });

  return result;
};

/**
 * Build minimal validation HTML from structured paragraphs.
 *
 * For parsers that consume structured data (JSON sections, RTF
 * paragraphs) rather than raw HTML, the source HTML is unsuitable
 * for validation: text from adjacent sections gets concatenated
 * without whitespace, creating phantom words like "zamítá.ii."
 * that the AST rightfully doesn't contain.
 *
 * This utility wraps each paragraph in a `<p>` tag so the
 * validator's cheerio-based word extraction sees proper word
 * boundaries between paragraphs.
 */
export const buildValidationHtml = (paragraphs: readonly string[]): string => {
  const parts: string[] = [];
  for (const p of paragraphs) {
    if (p.trim()) {
      parts.push(`<p>${p}</p>`);
    }
  }
  return `<body>${parts.join("")}</body>`;
};

/**
 * The text {@link buildValidationHtml} markup holds for `paragraphs`, read
 * without building or parsing it: blank paragraphs are left out, and an HTML
 * parser reads every CR line end as LF and drops NUL.
 */
export const validationParagraphs = (paragraphs: readonly string[]): string[] =>
  paragraphs
    .filter((paragraph) => paragraph.trim())
    .map((paragraph) =>
      paragraph.replace(/\r\n?/gu, "\n").replaceAll("\0", ""),
    );
