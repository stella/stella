import type { Element, ElementContent, Root } from "hast";

import type { ChatAnonRestoration } from "@/components/chat/chat-ui-tools-types";
import {
  carriesRestoredValue,
  restorationsIn,
  restoredLinkText,
} from "@/components/chat/rehype-anon-spans";
import {
  CITATION_SITE_PROPERTY,
  INLINE_ELEMENTS,
} from "@/components/chat/rehype-citation-lead-in";
import { citingSentenceOf } from "@/features/case-law/citation-check/citing-sentence.logic";
import type { TextRange } from "@/features/case-law/citation-check/citing-sentence.logic";

/**
 * The link property carrying the whole sentence a link is cited for, which a
 * citation check judges. Absent where no sentence can be attributed to the
 * link. React receives it as `data-citing-sentence`.
 */
export const CITING_SENTENCE_PROPERTY = "dataCitingSentence";
export const CITING_SENTENCE_ATTRIBUTE = "data-citing-sentence";

/** A value the chat withheld from its model, restored by `rehypeAnonSpans`. */
const RESTORED_ELEMENT = "stll-anon";

// What a sentence runs through besides plain inline markup.
const SENTENCE_ELEMENTS: ReadonlySet<string> = new Set([
  ...INLINE_ELEMENTS,
  "a",
  "code",
  RESTORED_ELEMENT,
]);

type LinkInText = TextRange & { link: Element };
type Paragraph = {
  /** The prose with each restored value as the placeholder the model saw. */
  text: string;
  links: LinkInText[];
  placeholders: TextRange[];
  /** `unmapped` once a restored value names no placeholder. */
  restored: "mapped" | "unmapped";
};

const emptyParagraph = (): Paragraph => ({
  text: "",
  links: [],
  placeholders: [],
  restored: "mapped",
});

const addInline = (paragraph: Paragraph, node: ElementContent) => {
  if (node.type === "text") {
    const restored = restoredLinkText(node);
    if (restored === undefined) {
      paragraph.text += node.value;
      return;
    }
    for (const part of restored) {
      addInline(paragraph, part);
    }
    return;
  }
  if (node.type !== "element") {
    return;
  }
  const start = paragraph.text.length;
  if (node.tagName === RESTORED_ELEMENT) {
    const { ph } = node.properties;
    if (typeof ph !== "string" || ph === "") {
      paragraph.restored = "unmapped";
      return;
    }
    paragraph.text += ph;
    paragraph.placeholders.push({ start, end: paragraph.text.length });
    return;
  }
  for (const child of node.children) {
    addInline(paragraph, child);
  }
  if (node.tagName === "a") {
    paragraph.links.push({ link: node, start, end: paragraph.text.length });
  }
};

const attribute = (
  { links, placeholders, restored, text }: Paragraph,
  restorations: readonly ChatAnonRestoration[],
) => {
  // The whole paragraph, not one sentence: a value the marking missed may
  // itself hold a stop, and half of it is still the value.
  if (
    links.length === 0 ||
    restored === "unmapped" ||
    carriesRestoredValue(text, restorations)
  ) {
    return;
  }
  for (const target of links) {
    const sentence = citingSentenceOf({ links, placeholders, text }, target);
    if (sentence !== null) {
      target.link.properties = {
        ...target.link.properties,
        [CITING_SENTENCE_PROPERTY]: sentence,
      };
    }
  }
};

const visit = (
  parent: Root | Element,
  restorations: readonly ChatAnonRestoration[],
) => {
  let paragraph = emptyParagraph();
  for (const child of parent.children) {
    if (child.type === "doctype") {
      continue;
    }
    if (child.type !== "element") {
      addInline(paragraph, child);
      continue;
    }
    if (child.tagName === "br") {
      paragraph.text += "\n";
      continue;
    }
    if (
      SENTENCE_ELEMENTS.has(child.tagName) ||
      child.properties[CITATION_SITE_PROPERTY] !== undefined
    ) {
      addInline(paragraph, child);
      continue;
    }
    attribute(paragraph, restorations);
    paragraph = emptyParagraph();
    visit(child, restorations);
  }
  attribute(paragraph, restorations);
};

/**
 * Gives every link the sentence it is cited for. A restored value stands in
 * it as its placeholder, because the sentence is read by a model again; where
 * one cannot be mapped the paragraph's links get no sentence. Runs after
 * `rehypeAnonSpans`, which marks those values, and before
 * `rehypeCitationLeadIn`, which moves a court's abbreviation out of the text
 * and onto the link.
 */
export const rehypeCitingSentence = () => (tree: Root) => {
  visit(tree, restorationsIn(tree));
};
