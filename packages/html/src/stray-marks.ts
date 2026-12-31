// parser-output-unchanged: The new tag checks reuse the element list. Existing stray mark handling and recorded parser outputs are unchanged.
/**
 * Which `<` of a printed text open a start tag.
 *
 * Scanned text prints signs such as `<S=95 (2)` or `<fcc.`. HTML takes any
 * `<` before a letter as a tag, so a reader drops every word up to the next
 * `>`. A mark that opens no element is escaped, so its words stay text.
 *
 * Only the tokens of the tokenizer that parses the markup are judged: a start
 * tag token is a tag where HTML defines an element of its name, or a later end
 * tag token prints that name. Every other mark is stray, and so is one whose
 * tag never ends. What a tag prints after its name is never judged.
 *
 * So an element that lost a closing quote runs on to the next one, and the
 * words it takes are lost, as in any HTML reader. Such a tag is long, and
 * `overlongTags` counts the tags that are.
 */
import { panic } from "better-result";
import {
  ErrorCodes,
  type ParserError,
  Token,
  Tokenizer,
  TokenizerMode,
} from "parse5";

/** Longer, in characters, than a start tag of a court opinion should be. */
export const OVERLONG_TAG_LENGTH = 1000;

export type EscapedMarkup =
  | {
      readonly status: "settled";
      readonly markup: string;
      /** Whether any start tag is left. */
      readonly hasTag: boolean;
      /**
       * Start tags left that print more than `OVERLONG_TAG_LENGTH` characters,
       * the data of embedded images left out.
       */
      readonly overlongTags: number;
    }
  /** Too many marks that each run on: which are stray is not known. */
  | { readonly status: "unsettled" };

/** Every element the HTML standard names, the obsolete ones included. */
const HTML_ELEMENTS: ReadonlySet<string> = new Set(
  `a abbr acronym address applet area article aside audio b base basefont bdi
  bdo bgsound big blink blockquote body br button canvas caption center cite
  code col colgroup data datalist dd del details dfn dialog dir div dl dt em
  embed fieldset figcaption figure font footer form frame frameset h1 h2 h3 h4
  h5 h6 head header hgroup hr html i iframe img input ins isindex kbd keygen
  label legend li link listing main map mark marquee math menu menuitem meta
  meter multicol nav nextid nobr noembed noframes noscript object ol optgroup
  option output p param picture plaintext pre progress q rb rp rt rtc ruby s
  samp script search section select slot small source spacer span strike strong
  style sub summary sup svg table tbody td template textarea tfoot th thead
  time title tr track tt u ul var video wbr xmp`.split(/\s+/u),
);

/** Drawings and formulas inside a page; only names no court prints as a word. */
const EMBEDDED_ELEMENTS: ReadonlySet<string> = new Set(
  `circle clippath defs ellipse g lineargradient path polygon polyline
  radialgradient rect tspan use mfrac mi mn mo mover mrow mspace msqrt mstyle
  msub msubsup msup mtable mtd mtext mtr munder munderover`.split(/\s+/u),
);

// parser-output-unchanged: expose the same names to the metadata predicate.
export const ELEMENT_NAMES: readonly string[] = [
  ...HTML_ELEMENTS,
  ...EMBEDDED_ELEMENTS,
];

// Sticky matching checks only the name at the given opening bracket.
const TAG_START =
  /<(?:!--|!doctype\b|!\[cdata\[|\?[a-z]|\/?(?<name>[a-z][\w.-]*(?::[\w.-]+)?)(?=[\s/>]))/iuy;

const isElementName = (name: string): boolean =>
  name.includes(":") ||
  HTML_ELEMENTS.has(name.toLowerCase()) ||
  EMBEDDED_ELEMENTS.has(name.toLowerCase());

export const isHtmlTagAt = (text: string, offset: number): boolean => {
  TAG_START.lastIndex = offset;
  const match = TAG_START.exec(text);
  if (!match) {
    return false;
  }
  const name = match.groups?.["name"];
  return name === undefined || isElementName(name);
};

/** Whether a text is a page: a comment or a lone closing tag makes none. */
export const hasHtmlTags = (text: string): boolean => {
  for (let i = text.indexOf("<"); i !== -1; i = text.indexOf("<", i + 1)) {
    TAG_START.lastIndex = i;
    const name = TAG_START.exec(text)?.groups?.["name"];
    if (name !== undefined && text[i + 1] !== "/" && isElementName(name)) {
      return text.includes(">", i + 1);
    }
  }
  return false;
};

/**
 * How the content of an element that holds no markup is read. Opened by a
 * stray mark, such an element would take all text after it, so one the
 * tokenizer reads to no end tag is stray.
 */
const CONTENT_MODES: ReadonlyMap<string, Tokenizer["state"]> = new Map([
  ["title", TokenizerMode.RCDATA],
  ["textarea", TokenizerMode.RCDATA],
  ["style", TokenizerMode.RAWTEXT],
  ["xmp", TokenizerMode.RAWTEXT],
  ["iframe", TokenizerMode.RAWTEXT],
  ["noembed", TokenizerMode.RAWTEXT],
  ["noframes", TokenizerMode.RAWTEXT],
  ["noscript", TokenizerMode.RAWTEXT],
  ["script", TokenizerMode.SCRIPT_DATA],
  ["plaintext", TokenizerMode.PLAINTEXT],
]);

/**
 * How often a text may be read again after its stray marks, in lengths of the
 * text. A mark is followed by its own words, so a printed text is read about
 * twice. A text past this is `unsettled`: no part of it is given as read.
 */
const REREAD_LIMIT = 16;

class TagTokenizer extends Tokenizer {
  /** The tag being read, or null outside one. */
  get openTag(): Token.TagToken | null {
    const token = this.currentToken;
    return token?.type === Token.TokenType.START_TAG ||
      token?.type === Token.TokenType.END_TAG
      ? token
      : null;
  }
}

/** What the tokenizer reads from a `<`, by its place in the text. */
type MarkupToken = { readonly start: number; readonly end: number } & (
  | {
      readonly type: "start-tag";
      readonly name: string;
      /** The characters the tag prints, less the images it embeds. */
      readonly length: number;
    }
  | { readonly type: "end-tag"; readonly name: string }
  /** A start tag that never ends, or whose content never does. */
  | { readonly type: "unfinished" }
  /** A comment, a doctype or an end tag that never ends. */
  | { readonly type: "other" }
  /** A mark found to open no tag. */
  | { readonly type: "stray" }
);

/** The attributes that may embed an image. */
const IMAGE_ATTRIBUTES: ReadonlySet<string> = new Set(["src", "srcset"]);

/** An embedded image. Its URL holds no space and no markup. */
const EMBEDDED_IMAGE = /^data:image\/[^\s<]*/u;

const printedLength = ({ attrs }: Token.TagToken, length: number): number => {
  let printed = length;
  for (const { name, value } of attrs) {
    if (IMAGE_ATTRIBUTES.has(name)) {
      printed -= EMBEDDED_IMAGE.exec(value)?.[0].length ?? 0;
    }
  }
  return printed;
};

type ReadTokensOptions = {
  readonly markup: string;
  /** Where the reading starts, outside any tag. */
  readonly from: number;
  /**
   * By content element, a place after which no end tag closes it. Once one is
   * read to the end in vain, the later ones of its name are known to be stray.
   */
  readonly unclosed: Map<string, number>;
  /** Told each token in order. The reading stops where it returns false. */
  readonly onToken: (token: MarkupToken) => boolean;
  /** Whether the token at `start` is known, so the reading can stop there. */
  readonly isKnown: (start: number) => boolean;
};

/** Reads the tokens of `markup`, and returns how far it read. */
const readTokens = ({
  from,
  isKnown,
  markup,
  onToken,
  unclosed,
}: ReadTokensOptions): number => {
  const reading: {
    stoppedAt: number | null;
    /** The element whose content is being read in a mode of its own. */
    content: Extract<MarkupToken, { type: "start-tag" }> | null;
  } = { stoppedAt: null, content: null };
  const stop = (at: number) => {
    reading.stoppedAt = at;
    tokenizer.pause();
  };
  const report = (token: MarkupToken) => {
    if (reading.stoppedAt === null && !onToken(token)) {
      stop(token.end);
    }
  };
  const placeOf = ({ location }: Pick<Token.TagToken, "location">) =>
    location === null || reading.stoppedAt !== null
      ? null
      : { start: from + location.startOffset, end: from + location.endOffset };
  const onOther = (token: Pick<Token.TagToken, "location">) => {
    const place = placeOf(token);
    if (place !== null) {
      report({ type: "other", ...place });
    }
  };
  const ignore = () => undefined;
  const tokenizer = new TagTokenizer(
    { sourceCodeLocationInfo: true },
    {
      onCharacter: ignore,
      onComment: onOther,
      onDoctype: onOther,
      onEof: ignore,
      onNullCharacter: ignore,
      onWhitespaceCharacter: ignore,
      onParseError: ({ code }: ParserError) => {
        const { openTag } = tokenizer;
        if (
          code !== ErrorCodes.eofInTag ||
          openTag === null ||
          reading.content !== null
        ) {
          return;
        }
        const place = placeOf(openTag);
        if (place !== null) {
          report({
            type:
              openTag.type === Token.TokenType.START_TAG
                ? "unfinished"
                : "other",
            start: place.start,
            end: markup.length,
          });
        }
      },
      onEndTag: (token) => {
        const place = placeOf(token);
        if (place === null) {
          return;
        }
        // Within such content the tokenizer reads no end tag but its own.
        if (reading.content !== null) {
          report({ ...reading.content, end: place.start });
          reading.content = null;
        }
        report({ type: "end-tag", name: token.tagName, ...place });
      },
      onStartTag: (token) => {
        const place = placeOf(token);
        if (place === null) {
          return;
        }
        const { end, start } = place;
        if (isKnown(start)) {
          stop(end);
          return;
        }
        // A second opener read as an attribute name belongs to the next
        // tag. Quoted attribute values may legitimately contain markup.
        if (
          token.attrs.some(({ name }) => name.includes("<")) &&
          !token.attrs.some(({ value }) => value.includes("<"))
        ) {
          report({ type: "unfinished", start, end });
          return;
        }
        const name = token.tagName;
        const tag = {
          type: "start-tag",
          name,
          start,
          end,
          length: printedLength(token, end - start),
        } as const;
        const mode = CONTENT_MODES.get(name);
        if (mode === undefined) {
          report(tag);
        } else if (start >= (unclosed.get(name) ?? Infinity)) {
          report({ type: "unfinished", start, end });
        } else {
          tokenizer.state = mode;
          reading.content = tag;
        }
      },
    },
  );
  tokenizer.write(markup.slice(from), true);
  const { content, stoppedAt } = reading;
  if (stoppedAt !== null) {
    return stoppedAt;
  }
  if (content !== null) {
    unclosed.set(content.name, content.start);
    report({
      type: "unfinished",
      start: content.start,
      end: markup.length,
    });
  }
  return markup.length;
};

/**
 * The tokens of `markup`, rightmost first, its stray marks told apart, or null
 * past `REREAD_LIMIT`.
 *
 * Whether a tag is closed rests on the tokens after it alone, so they are
 * settled from the end of the text. A stray mark may have taken real tags with
 * it: the tokenizer then goes on at the next character, up to a token that is
 * already settled.
 */
const settleTokens = (markup: string): readonly MarkupToken[] | null => {
  /** Read and not yet settled, leftmost first. All stand before `settled`. */
  const pending: MarkupToken[] = [];
  const settled: MarkupToken[] = [];
  /** How many settled end tags print each name. */
  const closers = new Map<string, number>();
  const unclosed = new Map<string, number>();

  const countCloser = (token: MarkupToken, change: 1 | -1) => {
    if (token.type === "end-tag") {
      closers.set(token.name, (closers.get(token.name) ?? 0) + change);
    }
  };
  /** Takes back what is settled before `place`: a new token holds it. */
  const unsettleBefore = (place: number) => {
    for (
      let next = settled.at(-1);
      next !== undefined && next.start < place;
      next = settled.at(-1)
    ) {
      settled.pop();
      countCloser(next, -1);
    }
  };
  const isKnown = (start: number): boolean => {
    unsettleBefore(start);
    return settled.at(-1)?.start === start;
  };
  const onToken = (token: MarkupToken): boolean => {
    if (isKnown(token.start)) {
      return false;
    }
    // An unfinished tag is stray, so it holds nothing.
    if (token.type !== "unfinished") {
      unsettleBefore(token.end);
    }
    pending.push(token);
    return true;
  };
  const readFrom = (from: number): number =>
    readTokens({ markup, from, unclosed, onToken, isKnown }) - from;
  const opensNoTag = (token: MarkupToken): boolean => {
    switch (token.type) {
      case "start-tag": {
        return (
          !HTML_ELEMENTS.has(token.name) && (closers.get(token.name) ?? 0) === 0
        );
      }
      case "unfinished": {
        return true;
      }
      case "end-tag":
      case "other":
      case "stray": {
        return false;
      }
      default: {
        token satisfies never;
        return panic("A markup token has an unknown type");
      }
    }
  };

  let reread = 0;
  readFrom(0);
  for (let token = pending.pop(); token !== undefined; token = pending.pop()) {
    if (opensNoTag(token)) {
      if (reread > markup.length * REREAD_LIMIT) {
        return null;
      }
      const { start } = token;
      // Below the tokens read after it, so it is settled once they are.
      pending.push({ type: "stray", start, end: start + 1 });
      reread += readFrom(start + 1);
    } else {
      settled.push(token);
      countCloser(token, 1);
    }
  }
  return settled;
};

/** Escape stray openers. A caller can substitute a same-width token
 * at the original and output offsets, outside quoted attributes. */
export const escapeMarks = (
  markup: string,
  replaceStray?: (source: number, escaped: number) => string | undefined,
): EscapedMarkup => {
  const tokens = settleTokens(markup);
  if (tokens === null) {
    return { status: "unsettled" };
  }
  let escaped = "";
  let from = 0;
  let hasTag = false;
  let overlongTags = 0;
  for (const token of tokens.toReversed()) {
    if (token.type === "stray") {
      escaped += markup.slice(from, token.start);
      const replacement = replaceStray?.(token.start, escaped.length);
      escaped += replacement ?? "&lt;";
      from = token.start + (replacement?.length ?? 1);
    } else if (token.type === "start-tag") {
      hasTag = true;
      if (token.length > OVERLONG_TAG_LENGTH) {
        overlongTags += 1;
      }
    }
  }
  return {
    status: "settled",
    markup: escaped + markup.slice(from),
    hasTag,
    overlongTags,
  };
};
