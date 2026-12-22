// Sentence punctuation also occurs inside citations and abbreviations.
const CLAUSE_END = /(?:;|\r?\n[ \t]*\r?\n)+/gu;

// Retain the delimiter so callers can reconstruct the exact source and
// choose independently how much punctuation belongs in a citation.
export function* provisionClauses(source: string) {
  let start = 0;
  for (const boundary of source.matchAll(CLAUSE_END)) {
    const end = boundary.index + boundary[0].length;
    yield { start, text: source.slice(start, end) };
    start = end;
  }
  if (start < source.length) {
    yield { start, text: source.slice(start) };
  }
}
