/**
 * The tree of one text column, and the two counts of its nodes.
 *
 * The display limit counts the nodes a parsed tree holds. The work of a column
 * read for comparison counts every node its parsers build: HTML repair may
 * build far more than the markup prints tags, a fragment has helpers outside
 * its tree, and a text may be parsed once only to tell which parser reads it.
 * So each HTML node built on that work is counted before it is built. The XML
 * parser cannot be stopped, but it repairs nothing, so the nodes it may build
 * are counted from the text before it reads any.
 */
import { panic, Result } from "better-result";
import { decodeHTML, decodeHTMLStrict } from "entities";

import { type CheerioAPI, load } from "@stll/html";
import {
  type HtmlLoadOptions,
  HtmlNodeLimitExceeded,
  loadWithNodeLimit,
} from "@stll/html/bounded";
import { type AnyNode, hasChildren, isText } from "@stll/html/nodes";

import { type ColumnWork, endWork, spendWork } from "./column-work";
import { COURTLISTENER_TEXT_LIMITS, type TextBudget } from "./outcome";

const OVER_NODES = { status: "over-limit", limit: "DOM_NODES" } as const;
const OVER_DEPTH = { status: "over-limit", limit: "DOM_DEPTH" } as const;

/**
 * The most nodes built for one tree of a column read for comparison. Above the
 * display limit, as a tree within that may have helpers and removed nodes.
 */
const COMPARED_TREE_NODES = 2 * COURTLISTENER_TEXT_LIMITS.DOM_NODES;

/** The nodes one more tree may build on `work`. */
const allowanceOf = (work: ColumnWork): number =>
  work.status === "spent" ? 0 : Math.min(work.left, COMPARED_TREE_NODES);

/** Charges a tree refused at `allowance`; one the work refused ends it. */
const refuseTree = (work: ColumnWork, allowance: number) => {
  if (allowance < COMPARED_TREE_NODES) {
    endWork(work);
  } else {
    spendWork(work, allowance);
  }
  return OVER_NODES;
};

type LoadedTree = { readonly status: "loaded"; readonly $: CheerioAPI };

type LoadHtmlOptions = {
  readonly budget: TextBudget;
  readonly html: string;
  readonly isDocument: boolean;
  readonly options?: HtmlLoadOptions | undefined;
};

/** Keep ambiguous entity prefixes literal in prose. Attributes and source
 * offsets still belong to the original HTML. */
const preservePrefixes = ($: CheerioAPI, html: string) => {
  const pending: AnyNode[] = [rootOf($)];
  for (const node of pending) {
    if (hasChildren(node)) {
      for (const child of node.children) {
        pending.push(child);
      }
    } else if (isText(node) && node.sourceCodeLocation) {
      const { startOffset, endOffset } = node.sourceCodeLocation;
      const raw = html.slice(startOffset, endOffset);
      if (raw.includes("&")) {
        const source = raw.replace(/\r\n?/gu, "\n");
        if (decodeHTML(source) === node.data) {
          node.data = decodeHTMLStrict(source);
        }
      }
    }
  }
};

export const loadHtml = ({
  budget: { work },
  html,
  isDocument,
  options: supplied,
}: LoadHtmlOptions): LoadedTree | typeof OVER_NODES => {
  const check = /&(?:[a-zA-Z]|#)/u.test(html);
  const options = check
    ? { ...supplied, sourceCodeLocationInfo: true }
    : supplied;
  const loadedTree = ($: CheerioAPI): LoadedTree => {
    if (check) {
      preservePrefixes($, html);
    }
    return { status: "loaded", $ };
  };
  if (work === null) {
    return loadedTree(load(html, options, isDocument));
  }
  const maxNodes = allowanceOf(work);
  const loaded = loadWithNodeLimit({ html, isDocument, maxNodes, options });
  if (Result.isError(loaded)) {
    return HtmlNodeLimitExceeded.is(loaded.error)
      ? refuseTree(work, maxNodes)
      : panic(loaded.error.message, loaded.error);
  }
  const { $, nodes } = loaded.value;
  spendWork(work, nodes);
  return loadedTree($);
};

/**
 * The places where the XML parser may start a node: at a `<` that begins no
 * end tag, and at the text after a `>`, as all markup ends in one.
 */
const XML_NODE_START = /<(?!\/\p{L})|>(?=[^<])/gu;

/**
 * No fewer nodes than the XML parser builds of `xml`, read from the text
 * alone; null once they pass `most`. It is their number where the text is well
 * formed and prints no `>` of its own, in an attribute or a comment say.
 */
export const xmlNodesWithin = (xml: string, most: number): number | null => {
  // The root, and the text before any markup.
  let nodes = xml === "" || xml.startsWith("<") ? 1 : 2;
  // Markup still open at the end of the text leaves its rest as a text, a
  // closing tag too.
  if (xml.lastIndexOf("<") > xml.lastIndexOf(">")) {
    nodes += 1;
  }
  for (const { index } of xml.matchAll(XML_NODE_START)) {
    // A CDATA section is a node that holds another, its text.
    nodes += xml.startsWith("<![", index) ? 2 : 1;
    if (nodes > most) {
      return null;
    }
  }
  return nodes > most ? null : nodes;
};

export const loadXml = (
  { work, recordRanges }: TextBudget,
  xml: string,
): LoadedTree | typeof OVER_NODES => {
  if (work !== null) {
    const maxNodes = allowanceOf(work);
    const nodes = xmlNodesWithin(xml, maxNodes);
    if (nodes === null) {
      return refuseTree(work, maxNodes);
    }
    spendWork(work, nodes);
  }
  return {
    status: "loaded",
    $: load(xml, {
      xml: recordRanges
        ? { xmlMode: true, withStartIndices: true, withEndIndices: true }
        : true,
    }),
  };
};

export const rootOf = ($: CheerioAPI) =>
  $.root().toArray().at(0) ?? panic("A loaded tree has no root");

/**
 * Charges the nodes `root` holds to the display limit and measures its
 * nesting, without recursing, before any walk does. Stops at the first limit
 * passed, so an oversized tree is not read to its end; `null` when the tree is
 * within both.
 */
export const spendDomNodes = (
  budget: TextBudget,
  root: AnyNode,
): typeof OVER_NODES | typeof OVER_DEPTH | null => {
  const stack: { node: AnyNode; depth: number }[] = [{ node: root, depth: 0 }];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    budget.domNodes += 1;
    if (budget.domNodes > COURTLISTENER_TEXT_LIMITS.DOM_NODES) {
      return OVER_NODES;
    }
    if (next.depth > COURTLISTENER_TEXT_LIMITS.DOM_DEPTH) {
      return OVER_DEPTH;
    }
    if ("children" in next.node) {
      for (const child of next.node.children) {
        stack.push({ node: child, depth: next.depth + 1 });
      }
    }
  }
  return null;
};
