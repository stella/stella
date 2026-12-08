type QuoteSpan = { start: number; end: number };

const WHITESPACE = /\s/u;

/**
 * The text with every whitespace run read as one space, and for each kept
 * character the offset it came from. Leading and trailing runs are dropped.
 */
const collapseWhitespace = (text: string) => {
  let collapsed = "";
  const offsets: number[] = [];
  let pendingSpace = -1;
  for (let index = 0; index < text.length; index++) {
    const character = text.charAt(index);
    if (WHITESPACE.test(character)) {
      if (pendingSpace === -1) {
        pendingSpace = index;
      }
      continue;
    }
    if (pendingSpace !== -1 && collapsed.length > 0) {
      collapsed += " ";
      offsets.push(pendingSpace);
    }
    pendingSpace = -1;
    collapsed += character;
    offsets.push(index);
  }
  return { collapsed, offsets };
};

/**
 * Where a quoted passage sits in a document's text, end exclusive. An exact
 * occurrence wins; otherwise the quote matches with whitespace runs read as
 * one space, so a quote copied across a line break still finds its passage.
 * The first occurrence is returned. Null when the text does not hold it.
 */
export const locateDeadlineQuote = (
  text: string,
  quote: string,
): QuoteSpan | null => {
  const exact = quote.length === 0 ? -1 : text.indexOf(quote);
  if (exact !== -1) {
    return { start: exact, end: exact + quote.length };
  }
  const needle = collapseWhitespace(quote).collapsed;
  if (needle.length === 0) {
    return null;
  }
  const haystack = collapseWhitespace(text);
  const found = haystack.collapsed.indexOf(needle);
  if (found === -1) {
    return null;
  }
  const start = haystack.offsets[found];
  const last = haystack.offsets[found + needle.length - 1];
  if (start === undefined || last === undefined) {
    return null;
  }
  return { start, end: last + 1 };
};
