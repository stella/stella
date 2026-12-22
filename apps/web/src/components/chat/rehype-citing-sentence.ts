import type { Element, ElementContent, Root } from "hast";

import {
  CITATION_SITE_PROPERTY,
  INLINE_ELEMENTS,
} from "@/components/chat/rehype-citation-lead-in";
import { citingSentenceOf } from "@/features/case-law/citation-check/citing-sentence.logic";
import type { TextRange } from "@/features/case-law/citation-check/citing-sentence.logic";

// What a sentence runs through besides plain inline markup.
const SENTENCE_ELEMENTS: ReadonlySet<string> = new Set([
  ...INLINE_ELEMENTS,
  "a",
  "code",
]);

type LinkInText = TextRange & { link: Element };
type Paragraph = { text: string; links: LinkInText[] };

const emptyParagraph = (): Paragraph => ({ text: "", links: [] });

const addInline = (paragraph: Paragraph, node: ElementContent) => {
  if (node.type === "text") {
    paragraph.text += node.value;
    return;
  }
  if (node.type !== "element") {
    return;
  }
  const start = paragraph.text.length;
  for (const child of node.children) {
    addInline(paragraph, child);
  }
  if (node.tagName === "a") {
    paragraph.links.push({ link: node, start, end: paragraph.text.length });
  }
};

type CitedLink = {
  paragraph: Paragraph;
  place: TextRange;
  /** Undefined until it is asked for. */
  sentence?: string | null;
};

const citedLinks = new WeakMap<Element, CitedLink>();

const keep = (paragraph: Paragraph) => {
  for (const { end, link, start } of paragraph.links) {
    citedLinks.set(link, { paragraph, place: { start, end } });
  }
};

const visit = (parent: Root | Element) => {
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
    keep(paragraph);
    paragraph = emptyParagraph();
    visit(child);
  }
  keep(paragraph);
};

/**
 * Keeps the paragraph each link stands in, for `citingSentenceOfLink`. It
 * reads no sentence: an answer is parsed again at every step of its stream,
 * and a check is offered only once it is finished. Runs before
 * `rehypeCitationLeadIn`, which moves a court's abbreviation out of the text
 * and onto the link.
 */
export const rehypeCitingSentence = () => (tree: Root) => {
  visit(tree);
};

/**
 * The whole sentence a link of a parsed answer is cited for, which a citation
 * check judges, or null where none can be attributed to it. Found when first
 * asked for.
 */
export const citingSentenceOfLink = (
  link: Element | undefined,
): string | null => {
  const cited = link === undefined ? undefined : citedLinks.get(link);
  if (cited === undefined) {
    return null;
  }
  if (cited.sentence === undefined) {
    cited.sentence = citingSentenceOf(cited.paragraph, cited.place);
  }
  return cited.sentence;
};
