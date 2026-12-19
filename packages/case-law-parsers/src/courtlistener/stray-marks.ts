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
/** What ends a tag, what cannot stand in one, and a quoted attribute value. */
const TAG_STOP = /[<>]|=\s*(["'])/gu;
const FIRST_ATTRIBUTE_VALUE = /[\s/]*[^\s"'<>/=]+\s*=/uy;
const NO_ATTRIBUTE = /[\s/]*>/uy;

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

const matchesAt = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** Whether a `>` closes the tag read from `at` before another `<` opens. */
const isClosed = (text: string, at: number): boolean => {
  TAG_STOP.lastIndex = at;
  for (
    let stop = TAG_STOP.exec(text);
    stop !== null;
    stop = TAG_STOP.exec(text)
  ) {
    const [mark, quote] = stop;
    if (quote === undefined) {
      return mark === ">";
    }
    const end = text.indexOf(quote, TAG_STOP.lastIndex);
    if (end !== -1) {
      TAG_STOP.lastIndex = end + 1;
    }
  }
  return false;
};

/**
 * `markup` with every `<` that opens no tag escaped. A `<` before a letter
 * opens one when a tag name follows it, a `>` closes it before the next `<`,
 * and, for a name that is neither closed anywhere in the text nor one HTML
 * leaves open, the name stands alone or an attribute with a value follows.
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
    const name = matchesAt(TAG_NAME, markup, at + 1)?.[0];
    if (name === undefined) {
      return "&lt;";
    }
    const end = at + 1 + name.length;
    const element = name.toLowerCase();
    const opens =
      isClosed(markup, end) &&
      (OPEN_ENDED_ELEMENTS.has(element) ||
        isClosedName(element) ||
        matchesAt(NO_ATTRIBUTE, markup, end) !== null ||
        matchesAt(FIRST_ATTRIBUTE_VALUE, markup, end) !== null);
    return opens ? mark : "&lt;";
  });
};
