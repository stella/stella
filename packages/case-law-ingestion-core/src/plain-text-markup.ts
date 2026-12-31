// parser-output-unchanged: narrow label markup while preserving recorded parser output.
import { ELEMENT_NAMES } from "@stll/html/stray-marks";

// Spell out both cases so neither Unicode folding nor the database locale
// admits additional letters. Section markers remain case sensitive.
const alternatives = (names: readonly string[]) =>
  names
    .join("|")
    .replace(/[a-z]/gu, (letter) => `[${letter}${letter.toUpperCase()}]`);

// Every HTML attribute that may stand without a value.
const bare = alternatives([
  "allowfullscreen",
  "async",
  "autofocus",
  "autoplay",
  "checked",
  "compact",
  "controls",
  "declare",
  "default",
  "defer",
  "disabled",
  "download",
  "formnovalidate",
  "hidden",
  "inert",
  "ismap",
  "itemscope",
  "loop",
  "multiple",
  "muted",
  "nohref",
  "nomodule",
  "noresize",
  "noshade",
  "novalidate",
  "nowrap",
  "open",
  "playsinline",
  "readonly",
  "required",
  "reversed",
  "selected",
]);
const blanks = String.raw` \t\n\f\r`;
const space = `[${blanks}]`;
const name = `(?:${alternatives(ELEMENT_NAMES)}|[A-Za-z][A-Za-z0-9-]*:[A-Za-z0-9:-]*)`;
// Something with a value, quotes closed, or attributes that stand alone. Words
// after a one-letter name (`<i diritti>`) are neither.
const values = `${space}[^<>"'=]*=(?:[^<>"']|"[^"]*"|'[^']*')*`;
const tag = `</?${name}(?:${values}|(?:${space}+(?:${bare}))*${space}*/?)>`;

// A single tag flanked by both angle marks is a quotation. Each tag
// of <<b>testo</b>> has only one neighbour, so both still match.
export const TAG_LIKE_MARKUP_SOURCE = String.raw`<!--|<!\[CDATA\[|<\?[A-Za-z]|(?<!<)${tag}|${tag}(?!>)`;

const TAG_LIKE_MARKUP = new RegExp(TAG_LIKE_MARKUP_SOURCE, "u");

export const containsTagLikeMarkup = (text: string): boolean =>
  text.includes("<") && TAG_LIKE_MARKUP.test(text);

export const plainTextMarkupSql =
  () => `CREATE OR REPLACE FUNCTION plain_text_has_markup(value text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN strpos(value, chr(60)) > 0 AND (value COLLATE "C" ~ $markup$${TAG_LIKE_MARKUP_SOURCE}$markup$);`;
