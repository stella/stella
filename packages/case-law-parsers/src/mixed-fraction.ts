/**
 * Where a fraction opens in publisher markup.
 *
 * A page sets `1½` as `1<sup>1</sup>⁄<sub>2</sub>` or as a fraction element
 * after the whole number, and its styling keeps the two apart. Flattened to
 * text they would join into another number (`11⁄2`), so a text walk puts a
 * space between a digit and the fraction that follows it.
 */

// parser-output-unchanged: new module; it adds a space only between a digit and the fraction markup directly after it, which no registered replay fixture holds.
import { type AnyNode, type Element, isTag, isText } from "@stll/html/nodes";

/** Classes and elements that hold a whole fraction. */
const FRACTION_CLASS = /(?:^|\s)(?:fraction|frac)(?:\s|$)/u;
const FRACTION_TAGS = ["fraction", "frac"];

const RAISED_CLASS = /(?:^|\s)(?:[a-z]+-)?super(?:script)?(?:\s|$)/u;

const NUMERATOR = /^\s*\d{1,3}\s*$/u;
/** A solidus and up to three digits; a year or a docket number is longer. */
const DENOMINATOR = /^\s*[/\u2044\u2215]\s*\d{1,3}(?!\d)/u;
const WHOLE_FRACTION = /^\s*\d{1,3}\s*[/\u2044\u2215]\s*\d{1,3}\s*$/u;

/** Characters that settle whether a denominator follows. */
const DENOMINATOR_WINDOW = 16;

const INLINE_WRAPPERS = new Set([
  "a",
  "b",
  "em",
  "font",
  "i",
  "span",
  "strong",
  "u",
]);

/** The first characters of the nodes' text, runs of whitespace as one space. */
const openingText = (nodes: readonly AnyNode[]): string => {
  let text = "";
  const pending = nodes.toReversed();
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (isText(node)) {
      text += node.data.replaceAll(/\s+/gu, " ").slice(0, DENOMINATOR_WINDOW);
    } else if (isTag(node)) {
      pending.push(...node.children.toReversed());
    }
    if (text.length >= DENOMINATOR_WINDOW) {
      break;
    }
  }
  return text;
};

/** What is printed right after an element, out of the wrappers it closes. */
const textAfter = (element: Element): string => {
  const following: AnyNode[] = [];
  let at: AnyNode = element;
  while (following.length < DENOMINATOR_WINDOW) {
    if (at.next !== null) {
      at = at.next;
      following.push(at);
      continue;
    }
    const { parent }: AnyNode = at;
    if (
      parent === null ||
      !isTag(parent) ||
      !INLINE_WRAPPERS.has(parent.name)
    ) {
      break;
    }
    at = parent;
  }
  return openingText(following);
};

/** Whether an element opens a fraction: its numerator, or the whole of it. */
export const opensFraction = (element: Element): boolean => {
  const classes = element.attribs["class"] ?? "";
  if (FRACTION_TAGS.includes(element.name) || FRACTION_CLASS.test(classes)) {
    return true;
  }
  if (element.name !== "sup" && !RAISED_CLASS.test(classes)) {
    return false;
  }
  const raised = openingText(element.children);
  return (
    WHOLE_FRACTION.test(raised) ||
    (NUMERATOR.test(raised) && DENOMINATOR.test(textAfter(element)))
  );
};

/** The space a flattened text needs before an element, or nothing. */
export const fractionGap = (precedingText: string, element: Element): string =>
  /\d$/u.test(precedingText) && opensFraction(element) ? " " : "";
