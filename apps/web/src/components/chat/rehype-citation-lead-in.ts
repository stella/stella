import type { Element, ElementContent, Root, Text } from "hast";

import { isKnownCourtAbbreviation } from "@stll/api-contract/case-law-court-abbreviations";
import { resolveLegalCitationLinks } from "@stll/api-contract/legal-citation-links";

import { chatAppOrigins } from "@/components/chat/chat-app-origins";
import {
  trimAnchoredTextEnd,
  trimAnchoredTextWhitespace,
} from "@/components/chat/rehype-markdown-source-offsets";
import { LEAD_IN_MAX_LENGTH } from "@/components/references/citation-lead-in.logic";

/**
 * The link property carrying the prose just before a link, which an inline
 * citation reads to tell whether the answer already named its court
 * (`leadInNamesCourt`). React receives it as `data-lead-in`.
 */
export const CITATION_LEAD_IN_PROPERTY = "dataLeadIn";
export const CITATION_LEAD_IN_ATTRIBUTE = "data-lead-in";

/**
 * A trailing bare court abbreviation absorbed from the text node immediately
 * before a link (e.g. `NS ` before `[25 Cdo 3528/2016](…)`) so the inline
 * decision chip renders `[NS] 25 Cdo 3528/2016` consistently. Non-matching
 * links re-emit the absorbed text so no prose is ever lost.
 */
export const CITATION_ABSORBED_COURT_PROPERTY = "dataAbsorbedCourt";
export const CITATION_ABSORBED_COURT_ATTRIBUTE = "data-absorbed-court";

/**
 * Marks an element an earlier plugin drew in place of a citation that is not
 * a link (a reader answer's `[[decision#paragraph]]` marker), so it gets the
 * same lead-in a link gets. Its value is the prose the site draws itself (the
 * words before the marker), which is part of the sentence for every later
 * citation's lead-in.
 */
export const CITATION_SITE_PROPERTY = "dataCitationSite";

const siteText = (node: Element): string | undefined => {
  const value = node.properties[CITATION_SITE_PROPERTY];
  return typeof value === "string" ? value : undefined;
};

// Elements a sentence runs through; anything else (a paragraph, a list item,
// a cell, a heading) ends the prose a link can be introduced by.
export const INLINE_ELEMENTS: ReadonlySet<string> = new Set([
  "abbr",
  "b",
  "bdi",
  "bdo",
  "cite",
  "del",
  "em",
  "i",
  "ins",
  "mark",
  "q",
  "s",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "u",
]);

const SKIPPED_ELEMENTS: ReadonlySet<string> = new Set(["code", "pre"]);

type Parent = Root | Element;

const textOf = (node: ElementContent): string => {
  if (node.type === "text") {
    return node.value;
  }
  if (node.type !== "element") {
    return "";
  }
  return `${siteText(node) ?? ""}${node.children.map(textOf).join("")}`;
};

const isInline = (parent: Parent): parent is Element =>
  parent.type === "element" && INLINE_ELEMENTS.has(parent.tagName);

type AncestorFrame = { parent: Parent; childIndex: number };

/** The prose before `node` inside its sentence's block, closest last. */
const leadInOf = (ancestors: readonly AncestorFrame[]) => {
  let text = "";
  for (let level = ancestors.length - 1; level >= 0; level -= 1) {
    const frame = ancestors[level];
    if (frame === undefined) {
      break;
    }
    const { parent, childIndex } = frame;
    for (let sibling = childIndex - 1; sibling >= 0; sibling -= 1) {
      const child = parent.children[sibling];
      if (child === undefined || child.type === "doctype") {
        continue;
      }
      text = `${textOf(child)}${text}`;
      if (text.length >= LEAD_IN_MAX_LENGTH) {
        return text.slice(-LEAD_IN_MAX_LENGTH);
      }
    }
    if (!isInline(parent)) {
      break;
    }
  }
  return text;
};

type TextSite = { text: Text; parent: Parent };

/** The text node right next to `node` on one side, within its block. */
const adjacentText = (
  ancestors: readonly AncestorFrame[],
  side: "before" | "after",
): TextSite | undefined => {
  const edgeText = (child: ElementContent, parent: Parent): TextSite | null => {
    if (child.type === "text") {
      return { text: child, parent };
    }
    if (child.type !== "element" || !INLINE_ELEMENTS.has(child.tagName)) {
      return null;
    }
    const inner =
      side === "before" ? child.children.at(-1) : child.children.at(0);
    return inner === undefined ? null : edgeText(inner, child);
  };
  for (let level = ancestors.length - 1; level >= 0; level -= 1) {
    const frame = ancestors[level];
    if (frame === undefined) {
      return undefined;
    }
    const { parent, childIndex } = frame;
    const neighbour =
      side === "before"
        ? parent.children[childIndex - 1]
        : parent.children[childIndex + 1];
    if (neighbour !== undefined && neighbour.type !== "doctype") {
      return edgeText(neighbour, parent) ?? undefined;
    }
    if (!isInline(parent)) {
      return undefined;
    }
  }
  return undefined;
};

const OPENS_PARENTHESIS = /\(\s*$/u;
const CLOSES_PARENTHESIS = /^\s*\)/u;
const TRAILING_COURT_ABBREVIATION =
  /(?:^|[\s([„"'])(?<abbr>[\p{L}]{2,6})(?<space>\s+)$/u;

/**
 * When the text node immediately preceding a link ends with a bare known court
 * abbreviation (e.g. `NS `, `NSS `, `ÚS `), strips that trailing abbreviation
 * and records it on the link so a matching decision citation renders a unified
 * `[NS] 25 Cdo 3528/2016` chip instead of `NS 25 Cdo 3528/2016`.
 */
const absorbTrailingCourtAbbreviation = (
  link: Element,
  ancestors: readonly AncestorFrame[],
): string | undefined => {
  if (link.tagName !== "a") {
    return undefined;
  }
  const before = adjacentText(ancestors, "before");
  if (before === undefined) {
    return undefined;
  }
  const match = TRAILING_COURT_ABBREVIATION.exec(before.text.value);
  const abbr = match?.groups?.["abbr"];
  const space = match?.groups?.["space"];
  const href = link.properties.href;
  if (abbr === undefined || space === undefined) {
    return undefined;
  }
  const citation = resolveLegalCitationLinks({
    appOrigins: chatAppOrigins(),
    url: typeof href === "string" ? href : null,
    sourceUrl: null,
  });
  if (
    !isKnownCourtAbbreviation({
      country:
        citation.type === "decision" ? citation.params.country : undefined,
      token: abbr,
    })
  ) {
    return undefined;
  }
  const removed = trimAnchoredTextEnd(
    before.text,
    before.parent,
    abbr.length + space.length,
  );
  return removed ? abbr : undefined;
};

/**
 * A link written inside parentheses keeps them tight: "( [§ 240](…) )" reads
 * "(§ 240)". Only whitespace goes, and only between a bracket and the link,
 * so the answer's words and punctuation stay as written. A citation site's
 * own words sit between it and the text before it, so they hold its bracket;
 * the punctuation a site closes on is its own text, so it may hold the other.
 */
const tightenParentheses = (
  link: Element,
  ancestors: readonly AncestorFrame[],
) => {
  const own = siteText(link);
  const closing = own === undefined ? undefined : link.children.at(0);
  const closesOnSite =
    closing?.type === "text" && CLOSES_PARENTHESIS.test(closing.value);
  const after = closesOnSite ? undefined : adjacentText(ancestors, "after");
  if (
    !closesOnSite &&
    (after === undefined || !CLOSES_PARENTHESIS.test(after.text.value))
  ) {
    return;
  }
  if (own !== undefined && own !== "") {
    if (OPENS_PARENTHESIS.test(own)) {
      link.properties = {
        ...link.properties,
        [CITATION_SITE_PROPERTY]: own.trimEnd(),
      };
      if (after !== undefined) {
        trimAnchoredTextWhitespace(after.text, after.parent, "start");
      }
    }
    return;
  }
  const before = adjacentText(ancestors, "before");
  if (before === undefined || !OPENS_PARENTHESIS.test(before.text.value)) {
    return;
  }
  trimAnchoredTextWhitespace(before.text, before.parent, "end");
  if (after !== undefined) {
    trimAnchoredTextWhitespace(after.text, after.parent, "start");
  }
};

/**
 * Gives every link and citation site the prose that introduces it and
 * tightens the parentheses around it. Runs after the source-offset pass, whose anchors it keeps.
 */
export const rehypeCitationLeadIn = () => (tree: Root) => {
  const ancestors: AncestorFrame[] = [];
  const visit = (parent: Parent) => {
    for (
      let childIndex = 0;
      childIndex < parent.children.length;
      childIndex += 1
    ) {
      const child = parent.children[childIndex];
      if (child?.type !== "element" || SKIPPED_ELEMENTS.has(child.tagName)) {
        continue;
      }
      ancestors.push({ parent, childIndex });
      if (
        child.tagName === "a" ||
        child.properties[CITATION_SITE_PROPERTY] !== undefined
      ) {
        const absorbedCourt = absorbTrailingCourtAbbreviation(child, ancestors);
        tightenParentheses(child, ancestors);
        const leadIn = leadInOf(ancestors);
        child.properties = {
          ...child.properties,
          [CITATION_LEAD_IN_PROPERTY]: leadIn,
          ...(absorbedCourt === undefined
            ? {}
            : { [CITATION_ABSORBED_COURT_PROPERTY]: absorbedCourt }),
        };
      } else {
        visit(child);
      }
      ancestors.pop();
    }
  };
  visit(tree);
};
