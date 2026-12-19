/**
 * The tree of one text column, and the two counts of its nodes.
 *
 * The display limit counts the nodes a parsed tree holds. The work of a column
 * read for comparison counts every node its parsers build: HTML repair may
 * build far more than the markup prints tags, a fragment has helpers outside
 * its tree, and a text may be parsed once only to tell which parser reads it.
 * So each HTML node built on that work is counted before it is built. The XML
 * parser repairs nothing and cannot be stopped, so its text is bounded before
 * it is read.
 */
import { panic, Result } from "better-result";

import { type CheerioAPI, load } from "@stll/html";
import {
  type HtmlLoadOptions,
  HtmlNodeLimitExceeded,
  loadWithNodeLimit,
} from "@stll/html/bounded";
import type { AnyNode } from "@stll/html/nodes";

import { type ColumnWork, endWork, spendWork } from "./column-work";
import { COURTLISTENER_TEXT_LIMITS, type TextBudget } from "./outcome";

const OVER_NODES = { status: "over-limit", limit: "DOM_NODES" } as const;
const OVER_DEPTH = { status: "over-limit", limit: "DOM_DEPTH" } as const;

/**
 * The most nodes built for one tree of a column read for comparison. Above the
 * display limit, as a tree within that may have helpers and removed nodes.
 */
const COMPARED_TREE_NODES = 2 * COURTLISTENER_TEXT_LIMITS.DOM_NODES;

/**
 * The most `<` an XML element prints, one for each of its tags. A well-formed
 * text with more of them for each node still allowed holds more nodes than
 * that, or prints them in comments or CDATA, and is refused either way.
 */
const XML_MARKS_PER_NODE = 2;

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

export const loadHtml = ({
  budget: { work },
  html,
  isDocument,
  options,
}: LoadHtmlOptions): LoadedTree | typeof OVER_NODES => {
  if (work === null) {
    return { status: "loaded", $: load(html, options, isDocument) };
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
  return { status: "loaded", $ };
};

const hasMoreMarksThan = (xml: string, most: number): boolean => {
  let marks = 0;
  for (let at = xml.indexOf("<"); at !== -1; at = xml.indexOf("<", at + 1)) {
    marks += 1;
    if (marks > most) {
      return true;
    }
  }
  return false;
};

/** The nodes of `root`, or null once those found pass `most`. */
const nodesWithin = (root: AnyNode, most: number): number | null => {
  const found: AnyNode[] = [root];
  for (const node of found) {
    if (!("children" in node)) {
      continue;
    }
    // Counted before they are held.
    if (found.length + node.children.length > most) {
      return null;
    }
    for (const child of node.children) {
      found.push(child);
    }
  }
  return found.length > most ? null : found.length;
};

export const loadXml = (
  { work }: TextBudget,
  xml: string,
): LoadedTree | typeof OVER_NODES => {
  if (work === null) {
    return { status: "loaded", $: load(xml, { xml: true }) };
  }
  const maxNodes = allowanceOf(work);
  if (hasMoreMarksThan(xml, maxNodes * XML_MARKS_PER_NODE)) {
    return refuseTree(work, maxNodes);
  }
  const $ = load(xml, { xml: true });
  const nodes = nodesWithin(rootOf($), maxNodes);
  if (nodes === null) {
    return refuseTree(work, maxNodes);
  }
  spendWork(work, nodes);
  return { status: "loaded", $ };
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
