/**
 * A `<` that opens no tag.
 *
 * Scanned headnotes print signs the scan read as `<S=95 (2)`, `<fcc.` or
 * `<g^For`. The HTML tokenizer says what reads as a start tag; this module
 * says which of those name an element.
 */
import { escapeMarks, type StartTag } from "@stll/html/stray-marks";

const ELEMENT_NAME = /^[a-z][\w-]*(?::[a-z][\w-]*)?$/u;
const ATTRIBUTE_NAME = /^[a-z_:][\w:.-]*$/u;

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

/**
 * An element is known where an end tag closes its name or HTML leaves it
 * open. Any other needs well-formed attributes and one bare word at most:
 * several are a sentence.
 */
const namesElement = ({
  attributes,
  hasRegularAttributes,
  isClosed,
  name,
}: StartTag): boolean =>
  isClosed ||
  OPEN_ENDED_ELEMENTS.has(name) ||
  (ELEMENT_NAME.test(name) &&
    hasRegularAttributes &&
    attributes.every((attribute) => ATTRIBUTE_NAME.test(attribute.name)) &&
    attributes.filter(({ isBare }) => isBare).length <= 1);

/** `markup` with every `<` that opens no tag escaped, so its words stay. */
export const escapeStrayMarks = (markup: string): string =>
  escapeMarks(markup, namesElement).markup;

/** Whether any `<` of `text` opens a tag. */
export const holdsTag = (text: string): boolean =>
  escapeMarks(text, namesElement).hasTag;
