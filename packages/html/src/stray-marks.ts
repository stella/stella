/**
 * Which `<` of a printed text open a start tag, as the tokenizer that parses
 * the markup reads them.
 *
 * Scanned text prints signs such as `<S=95 (2)` or `<fcc.`. An HTML reader
 * takes any `<` before a letter as a tag and drops every word up to the next
 * `>`. A mark that opens no tag is escaped, and what follows it is read again
 * as text.
 *
 * Markup without a parse error keeps every tag whose element the caller
 * knows: what a quoted attribute value holds is never looked at.
 */
import {
  ErrorCodes,
  type ParserError,
  Token,
  Tokenizer,
  TokenizerMode,
} from "parse5";

export type StartTag = {
  /** Lower-cased, as the tokenizer names it. */
  readonly name: string;
  readonly attributes: readonly {
    readonly name: string;
    /** Printed without a value. */
    readonly isBare: boolean;
  }[];
  /** An end tag of this name stands in the text. */
  readonly isClosed: boolean;
  /** Each attribute is printed once, and its name and value are well formed. */
  readonly hasRegularAttributes: boolean;
};

export type EscapedMarkup = {
  readonly markup: string;
  /** Whether any start tag is left. */
  readonly hasTag: boolean;
};

/** Attributes an HTML reader repairs, so their words may be a sentence. */
const IRREGULAR_ATTRIBUTE: ReadonlySet<ErrorCodes> = new Set([
  ErrorCodes.duplicateAttribute,
  ErrorCodes.missingAttributeValue,
  ErrorCodes.unexpectedCharacterInAttributeName,
  ErrorCodes.unexpectedCharacterInUnquotedAttributeValue,
  ErrorCodes.unexpectedEqualsSignBeforeAttributeName,
]);

/** How the content of an element that holds no markup is read. */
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
 * twice; marks past this are left as an HTML reader takes them.
 */
const REREAD_LIMIT = 16;

class TagTokenizer extends Tokenizer {
  /** Where the start tag being read begins, or null outside one. */
  get openTagStart(): number | null {
    return this.currentToken?.type === Token.TokenType.START_TAG
      ? (this.currentToken.location?.startOffset ?? null)
      : null;
  }
}

/** Whether the quoted value that ends before `end` holds a `<`. */
const quotedValueHoldsMark = (text: string, end: number): boolean => {
  const quote = text.charAt(end - 1);
  return text.lastIndexOf("<", end - 2) > text.lastIndexOf(quote, end - 2);
};

type TagReading = {
  /** The first `<` that opens no tag, and how far it was read, if any. */
  readonly stray: { readonly at: number; readonly readTo: number } | null;
  readonly hasTag: boolean;
};

type ReadTagsOptions = {
  readonly text: string;
  readonly isTag: (tag: Omit<StartTag, "isClosed">) => boolean;
  readonly onEndTag: (name: string) => void;
};

/** Reads `text` up to its first stray mark. */
const readTags = ({ isTag, onEndTag, text }: ReadTagsOptions): TagReading => {
  let stray: TagReading["stray"] = null;
  let hasTag = false;
  let hasRegularAttributes = true;
  const ignore = () => undefined;
  const stopAt = (at: number, readTo: number) => {
    stray ??= { at, readTo };
    tokenizer.pause();
  };
  const onParseError = ({ code, startOffset }: ParserError) => {
    const at = tokenizer.openTagStart;
    if (at === null) {
      return;
    }
    if (IRREGULAR_ATTRIBUTE.has(code)) {
      hasRegularAttributes = false;
    }
    const isStray =
      code === ErrorCodes.eofInTag ||
      // A `<` outside every quoted value.
      ((code === ErrorCodes.unexpectedCharacterInAttributeName ||
        code === ErrorCodes.unexpectedCharacterInUnquotedAttributeValue) &&
        text.charAt(startOffset) === "<") ||
      // A value that runs over a tag to a quote within a sentence: the value
      // lost its own closing quote.
      (code === ErrorCodes.missingWhitespaceBetweenAttributes &&
        quotedValueHoldsMark(text, startOffset));
    if (isStray) {
      stopAt(at, startOffset);
    }
  };
  const tokenizer = new TagTokenizer(
    { sourceCodeLocationInfo: true },
    {
      onCharacter: ignore,
      onComment: ignore,
      onDoctype: ignore,
      onEof: ignore,
      onNullCharacter: ignore,
      onWhitespaceCharacter: ignore,
      onParseError,
      onEndTag: ({ tagName }) => {
        hasRegularAttributes = true;
        if (stray === null) {
          onEndTag(tagName);
        }
      },
      onStartTag: ({ attrs, location, tagName: name }) => {
        const isRegular = hasRegularAttributes;
        hasRegularAttributes = true;
        if (location === null || stray !== null) {
          return;
        }
        const attributes = attrs.map((attribute) => {
          const printed = location.attrs?.[attribute.name];
          return {
            name: attribute.name,
            isBare:
              printed !== undefined &&
              printed.endOffset - printed.startOffset === attribute.name.length,
          };
        });
        if (
          name.includes("<") ||
          !isTag({ name, attributes, hasRegularAttributes: isRegular })
        ) {
          stopAt(location.startOffset, location.endOffset);
          return;
        }
        hasTag = true;
        const mode = CONTENT_MODES.get(name);
        if (mode !== undefined) {
          tokenizer.state = mode;
        }
      },
    },
  );
  tokenizer.write(text, true);
  return { stray, hasTag };
};

type MarksOptions = {
  readonly markup: string;
  readonly isTag: (tag: StartTag) => boolean;
  readonly closedNames: ReadonlySet<string>;
};

/** Every stray mark of `markup`, and the names its end tags print. */
const readMarks = ({ closedNames, isTag, markup }: MarksOptions) => {
  const strayMarks: number[] = [];
  const endTags = new Set<string>();
  const refused = new Set<string>();
  let hasTag = false;
  let reread = 0;
  let from = 0;
  while (reread <= markup.length * REREAD_LIMIT) {
    const reading = readTags({
      text: markup.slice(from),
      isTag: (tag) => {
        const accepted = isTag({ ...tag, isClosed: closedNames.has(tag.name) });
        if (!accepted) {
          refused.add(tag.name);
        }
        return accepted;
      },
      onEndTag: (name) => {
        endTags.add(name);
      },
    });
    hasTag ||= reading.hasTag;
    if (reading.stray === null) {
      break;
    }
    const { at, readTo } = reading.stray;
    strayMarks.push(from + at);
    reread += readTo - at;
    from += at + 1;
  }
  return { strayMarks, hasTag, endTags, refused };
};

/**
 * `markup` with each `<` that opens no tag escaped. One opens a tag where the
 * tokenizer reads a whole start tag from it, without another `<` outside its
 * quoted values, and `isTag` knows its element.
 */
export const escapeMarks = (
  markup: string,
  isTag: (tag: StartTag) => boolean,
): EscapedMarkup => {
  // End tags are known only once the text is read. The first reading takes
  // none as known, so it sees every end tag, and is the answer unless one of
  // them closes a mark it refused.
  const first = readMarks({ markup, isTag, closedNames: new Set() });
  const { hasTag, strayMarks } = first.refused.isDisjointFrom(first.endTags)
    ? first
    : readMarks({ markup, isTag, closedNames: first.endTags });
  let escaped = "";
  let from = 0;
  for (const at of strayMarks) {
    escaped += `${markup.slice(from, at)}&lt;`;
    from = at + 1;
  }
  return { markup: escaped + markup.slice(from), hasTag };
};
