import { Result } from "better-result";
import { decodeHTMLStrict } from "entities";

// parser-output-unchanged: Recorded pages read identically. Brackets without an element name stay in the text.
import { isHtmlTagAt } from "@stll/html/stray-marks";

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
// Seek a closer only for real tags. Consume nested '<' in malformed
// tags like <script <x>, but retry the second bracket of <<b> immediately.
const stripTags = (html: string): string => {
  let out = "";
  let cursor = 0;
  let commentsClosed = true;
  for (
    let open = html.indexOf("<");
    open !== -1;
    open = html.indexOf("<", cursor)
  ) {
    out += html.slice(cursor, open);
    if (!isHtmlTagAt(html, open)) {
      out += "<";
      cursor = open + 1;
      continue;
    }
    if (commentsClosed && html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end !== -1) {
        cursor = end + 3;
        continue;
      }
      // No later opener can have a terminator either.
      commentsClosed = false;
    }
    const close = html.indexOf(">", open + 1);
    if (close === -1) {
      return out + html.slice(open);
    }
    cursor = close + 1;
  }
  return out + html.slice(cursor);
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

export const readPlainText = (text: string): string =>
  decodeHtmlReferencesOnce(text)
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

export const stripHtml = ({ html }: { html: string }): string =>
  readPlainText(stripTags(html.replace(/<br\s*\/?>/giu, "\n")));
