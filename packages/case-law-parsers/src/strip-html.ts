import { Result } from "better-result";
import { decodeHTMLStrict } from "entities";

// parser-output-unchanged: [sk-courts] The adapter does not call stripHtml.
// parser-output-unchanged: [sk-us] The adapter does not call stripHtml.
// parser-output-unchanged: [pl-sn] Only the shared Polish parser's plain-text branch calls stripHtml, and this source always hands it HTML built from PDF paragraphs.
// parser-output-unchanged: [pl-ncourt] Only the shared Polish parser's plain-text branch calls stripHtml; this source's renderer tags every block it writes and an empty rendering is never parsed.
// parser-output-unchanged: [pl-tk] The adapter does not call stripHtml.
// parser-output-unchanged: [pl-nsa] The adapter does not call stripHtml.
// parser-output-unchanged: [at-courts] The adapter does not call stripHtml.
// parser-output-unchanged: [at-vfgh] The adapter does not call stripHtml.
// parser-output-unchanged: [at-vwgh] The adapter does not call stripHtml.
// parser-output-unchanged: [at-bvwg] The adapter does not call stripHtml.
// parser-output-unchanged: [at-lvwg] The adapter does not call stripHtml.
// parser-output-unchanged: [at-asylgh] The adapter does not call stripHtml.
// parser-output-unchanged: [at-ubas] The adapter does not call stripHtml.
// parser-output-unchanged: [at-uvs] The adapter does not call stripHtml.
// parser-output-unchanged: [at-verg] The adapter does not call stripHtml.
// parser-output-unchanged: [at-umse] The adapter does not call stripHtml.
// parser-output-unchanged: [at-bks] The adapter does not call stripHtml.
// parser-output-unchanged: [at-findok] The adapter does not call stripHtml.
// parser-output-unchanged: [hu-bhgy] The adapter does not call stripHtml.
// parser-output-unchanged: [pl-uodo] The adapter does not call stripHtml.
// parser-output-unchanged: [pl-uokik] Only the shared Polish parser's plain-text branch calls stripHtml, and this source always hands it HTML built from PDF paragraphs.
// parser-output-unchanged: [br-tst] The adapter does not call stripHtml.
// parser-output-unchanged: [coe-echr] The adapter does not call stripHtml.
// parser-output-unchanged: [cz-isir] The adapter does not call stripHtml.
// parser-output-unchanged: [cz-ns-sbirka] The adapter does not call stripHtml.
// parser-output-unchanged: [uk-fcl] The adapter does not call stripHtml.
/**
 * Remove every `<`…`>` span, taking each `<` to the next `>` exactly as
 * `/<[^>]*>/g` does, and leaving a trailing unterminated `<` in place.
 *
 * Written as a scan rather than a pattern because both regex spellings
 * are wrong in their own way on the multi-megabyte pages this runs over.
 * `[^>]*` re-walks the remainder of the input from every `<` when no `>`
 * follows, which is quadratic; narrowing it to `[^<>]*` is linear but
 * silently weakens the strip, leaving `<script` behind on input like
 * `<script <x>`. Indexed scanning is linear and keeps the original
 * meaning.
 */
const stripTags = (html: string): string => {
  let out = "";
  let cursor = 0;

  while (cursor < html.length) {
    const open = html.indexOf("<", cursor);
    if (open === -1) {
      return out + html.slice(cursor);
    }
    const close = html.indexOf(">", open + 1);
    if (close === -1) {
      // No closing bracket: `/<[^>]*>/` would not match here either.
      return out + html.slice(cursor);
    }
    out += html.slice(cursor, open);
    cursor = close + 1;
  }

  return out;
};

/**
 * Every entity form we decode, in one alternation so the whole string is
 * rewritten in a single pass.
 *
 * Decoding in separate passes double-unescapes: with `&amp;` replaced
 * before `&lt;`, the text `&amp;lt;` becomes `&lt;` and the next pass
 * turns it into `<`, so a document that escaped a literal `&lt;` comes
 * back as a bracket. One pass never re-reads what it just wrote.
 */
const HTML_ENTITY_PATTERN =
  /&(?<named>[A-Za-z][A-Za-z0-9]*);|&#[xX](?<hex>[0-9a-fA-F]+);|&#(?<dec>\d+);/gu;

/**
 * Replacer for HTML_ENTITY_PATTERN. Takes the captures positionally —
 * `replace` passes them in order before the offset — so the groups
 * object never has to be narrowed back out of the variadic tail.
 */
const decodeEntity = (
  entity: string,
  named: string | undefined,
  hex: string | undefined,
  dec: string | undefined,
): string => {
  if (named === "nbsp") {
    return " ";
  }
  if (named !== undefined) {
    return decodeHTMLStrict(entity);
  }

  const codePoint =
    hex === undefined
      ? Number.parseInt(dec ?? "", 10)
      : Number.parseInt(hex, 16);
  const decoded = Result.try(() => String.fromCodePoint(codePoint));
  // Invalid code points (out of range or lone surrogates) stay encoded.
  return Result.isError(decoded) ? entity : decoded.value;
};

/**
 * Decode the character references of text a publisher HTML-encoded once and
 * delivered without markup, in one pass: a court's own `&amp;lt;` comes back
 * as the `&lt;` it printed, never as a bracket.
 */
export const decodeHtmlReferencesOnce = (text: string): string =>
  text.replace(HTML_ENTITY_PATTERN, decodeEntity);

/**
 * Strip HTML tags, decode common entities (including numeric
 * &#xNN; and &#NNNN; forms), and collapse excessive newlines.
 */
export const stripHtml = (html: string): string =>
  decodeHtmlReferencesOnce(stripTags(html.replace(/<br\s*\/?>/giu, "\n")))
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
