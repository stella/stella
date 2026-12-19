/**
 * A `<` that opens no tag.
 *
 * Scanned headnotes print signs the scan read as `<S=95 (2)`, `<fcc.` or
 * `<g^For`. An HTML reader takes any `<` before a letter as a tag and drops
 * every word up to the next `>`, so such a mark is escaped before the markup
 * is read and its words stay text.
 */

const OPENING = /<(?=[A-Za-z])/gu;
const TAG_NAME = /[A-Za-z][A-Za-z0-9:_-]*(?=[\s/>])/uy;
const CLOSING_TAG = /<\/([A-Za-z][A-Za-z0-9:_-]*)/gu;

const BEFORE_VALUE = /[^<>=]*/uy;
/**
 * An attribute's value, up to where an HTML reader ends it. A quoted one that
 * runs over another tag has lost its closing quote.
 */
const VALUE =
  /[=]\s*(?:"(?:[^"<]|<(?!\/?[A-Za-z]))*"|'(?:[^'<]|<(?!\/?[A-Za-z]))*'|(?![\s"'])[^\s<>]*)/uy;

const NAMED_VALUE =
  /\s[A-Za-z_:][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gu;
/** A slash between attributes is a space to an HTML reader. */
const BETWEEN_FLAGS = /[\s/]+/u;
const FLAG = /^[A-Za-z_:][\w:.-]*$/u;

/** No bare word, or one: several are a sentence, not attributes. */
const hasAtMostOneFlag = (attributes: string): boolean => {
  const flags = attributes
    .replace(NAMED_VALUE, " ")
    .split(BETWEEN_FLAGS)
    .filter((flag) => flag !== "");
  return flags.length <= 1 && flags.every((flag) => FLAG.test(flag));
};

/** HTML elements whose end tag is absent or may be left out. */
const OPEN_ENDED_ELEMENTS = new Set([
  "area",
  "base",
  "body",
  "br",
  "col",
  "colgroup",
  "dd",
  "dt",
  "embed",
  "head",
  "hr",
  "html",
  "img",
  "input",
  "li",
  "link",
  "meta",
  "option",
  "p",
  "param",
  "source",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "wbr",
]);

const matchAt = (pattern: RegExp, text: string, at: number): string | null => {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? null;
};

/** The attributes of the tag whose name ends at `from`, or null where none ends. */
const attributesFrom = (text: string, from: number): string | null => {
  let at = from;
  while (at < text.length) {
    at += matchAt(BEFORE_VALUE, text, at)?.length ?? 0;
    if (text[at] === ">") {
      return text.slice(from, at);
    }
    const value = matchAt(VALUE, text, at);
    if (value === null) {
      return null;
    }
    at += value.length;
  }
  return null;
};

/**
 * `markup` with every `<` that opens no tag escaped. A `<` before a letter
 * opens one when a tag name follows it and a `>` outside its attribute values
 * closes it before the next `<`. A name that is neither closed anywhere in
 * the text nor one HTML leaves open also needs well-formed attributes: named
 * values, and one bare word at most.
 */
export const escapeStrayMarks = (markup: string): string => {
  let closedNames: Set<string> | undefined;
  const isClosedName = (name: string): boolean => {
    closedNames ??= new Set(
      Array.from(markup.matchAll(CLOSING_TAG), ([, closed = ""]) =>
        closed.toLowerCase(),
      ),
    );
    return closedNames.has(name);
  };
  return markup.replace(OPENING, (mark, at: number) => {
    const name = matchAt(TAG_NAME, markup, at + 1);
    if (name === null) {
      return "&lt;";
    }
    const attributes = attributesFrom(markup, at + 1 + name.length);
    if (attributes === null) {
      return "&lt;";
    }
    const element = name.toLowerCase();
    const opens =
      OPEN_ENDED_ELEMENTS.has(element) ||
      isClosedName(element) ||
      hasAtMostOneFlag(attributes);
    return opens ? mark : "&lt;";
  });
};
