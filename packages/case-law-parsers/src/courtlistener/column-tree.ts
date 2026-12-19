/**
 * The tree of one text column, within the cluster's budget.
 *
 * HTML repair may build far more nodes than the markup prints tags, so each
 * node of an HTML tree is charged before it is built. The XML parser repairs
 * nothing and cannot be stopped, so its text is bounded before it is read.
 */
import { panic, Result } from "better-result";

import { type CheerioOptions, load } from "@stll/html";
import { HtmlNodeLimitExceeded, loadWithNodeLimit } from "@stll/html/bounded";
import type { AnyNode } from "@stll/html/nodes";

import { COURTLISTENER_TEXT_LIMITS, type TextBudget } from "./outcome";

const OVER_NODES = { status: "over-limit", limit: "DOM_NODES" } as const;
const OVER_DEPTH = { status: "over-limit", limit: "DOM_DEPTH" } as const;

/**
 * The most `<` an XML element prints, one for each of its tags. A well-formed
 * text with more of them for each node still allowed holds more nodes than
 * that, or prints them in comments or CDATA, and is refused either way.
 */
const XML_MARKS_PER_NODE = 2;

const nodesLeft = ({ domNodes }: TextBudget): number =>
  COURTLISTENER_TEXT_LIMITS.DOM_NODES - domNodes;

/** Leaves the budget past its limit, as the refused tree would have. */
const refuseNodes = (budget: TextBudget) => {
  budget.domNodes = COURTLISTENER_TEXT_LIMITS.DOM_NODES + 1;
  return OVER_NODES;
};

type LoadHtmlOptions = {
  readonly budget: TextBudget;
  readonly html: string;
  readonly isDocument: boolean;
  readonly options?: CheerioOptions | undefined;
};

export const loadHtml = ({ budget, ...source }: LoadHtmlOptions) => {
  const loaded = loadWithNodeLimit({ ...source, maxNodes: nodesLeft(budget) });
  if (Result.isError(loaded)) {
    return HtmlNodeLimitExceeded.is(loaded.error)
      ? refuseNodes(budget)
      : panic(loaded.error.message, loaded.error);
  }
  const { $, nodes } = loaded.value;
  budget.domNodes += nodes;
  return { status: "loaded", $, nodes } as const;
};

/** Takes back the charge of a tree built only to tell which parser to use. */
export const chargeAsProbe = (budget: TextBudget, nodes: number): void => {
  budget.domNodes -= nodes;
  budget.probedNodes += nodes;
};

/**
 * Whether `root` nests past the limit, found without recursing, before any
 * walk recurses through it. The tree is charged for by then, whatever the
 * answer.
 */
export const depthLimit = (root: AnyNode): typeof OVER_DEPTH | null => {
  let level: readonly AnyNode[] = [root];
  for (let depth = 0; level.length > 0; depth += 1) {
    if (depth > COURTLISTENER_TEXT_LIMITS.DOM_DEPTH) {
      return OVER_DEPTH;
    }
    level = level.flatMap((node) => ("children" in node ? node.children : []));
  }
  return null;
};

/** Charges the nodes of `root`, those under each one before they are read. */
const spendTree = (budget: TextBudget, root: AnyNode): boolean => {
  budget.domNodes += 1;
  const queued = [root];
  for (const node of queued) {
    if (!("children" in node)) {
      continue;
    }
    budget.domNodes += node.children.length;
    if (nodesLeft(budget) < 0) {
      return false;
    }
    for (const child of node.children) {
      queued.push(child);
    }
  }
  return nodesLeft(budget) >= 0;
};

export const loadXml = (budget: TextBudget, xml: string) => {
  const allowed = nodesLeft(budget) * XML_MARKS_PER_NODE;
  let marks = 0;
  for (let at = xml.indexOf("<"); at !== -1; at = xml.indexOf("<", at + 1)) {
    marks += 1;
    if (marks > allowed) {
      return refuseNodes(budget);
    }
  }
  const $ = load(xml, { xml: true });
  const root =
    $.root().toArray().at(0) ?? panic("A loaded document has no root");
  return spendTree(budget, root)
    ? ({ status: "loaded", $, root } as const)
    : refuseNodes(budget);
};
