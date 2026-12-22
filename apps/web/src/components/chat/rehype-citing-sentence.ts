import type { Element, ElementContent, Root } from "hast";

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

// What a sentence runs through besides plain inline markup: inline code and a
// restored value (`rehypeAnonSpans`).
const SENTENCE_ELEMENTS: ReadonlySet<string> = new Set([
  ...INLINE_ELEMENTS,
  "a",
  "code",
  "stll-anon",
]);

type LinkInText = TextRange & { link: Element };
type Paragraph = { text: string; links: LinkInText[] };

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

const attribute = ({ links, text }: Paragraph) => {
  for (const [linkIndex, { link }] of links.entries()) {
    const sentence = citingSentenceOf({ linkIndex, links, text });
    if (sentence !== null) {
      link.properties = {
        ...link.properties,
        [CITING_SENTENCE_PROPERTY]: sentence,
      };
    }
  }
};

const visit = (parent: Root | Element) => {
  let paragraph: Paragraph = { text: "", links: [] };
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
    attribute(paragraph);
    paragraph = { text: "", links: [] };
    visit(child);
  }
  attribute(paragraph);
};

/**
 * Gives every link the sentence it is cited for, as the answer wrote it. Runs
 * before `rehypeCitationLeadIn`, which moves a court's abbreviation out of the
 * text and onto the link.
 */
export const rehypeCitingSentence = () => visit;
