// parser-output-unchanged: HTML parser bindings come from their package owner; DOM and serialization behavior are unchanged.
import { Result, TaggedError } from "better-result";
import { isText } from "domhandler";
import { adapter } from "parse5-htmlparser2-tree-adapter";

import { load } from "./load";
import type { CheerioOptions } from "./selection";

export type { CheerioAPI } from "./selection";

/** The markup builds more DOM than the caller's allocation budget allows. */
export class HtmlAllocationBudgetExceeded extends TaggedError(
  "HtmlAllocationBudgetExceeded",
)<{ message: string; maxDomAllocations: number }> {}

/** The markup builds more DOM nodes than the caller allows. */
export class HtmlNodeLimitExceeded extends TaggedError(
  "HtmlNodeLimitExceeded",
)<{ message: string; maxNodes: number }> {}

/** The parser failed on the markup for a reason other than the budget. */
export class HtmlParseFailed extends TaggedError("HtmlParseFailed")<{
  message: string;
  cause: unknown;
}> {}

/** What the parser is about to allocate. */
type Allocation = { readonly nodes: number; readonly attributes: number };

const ONE_NODE: Allocation = { nodes: 1, attributes: 0 };

/** The tree adapter, telling `charge` of each allocation before it is made. */
const chargedAdapter = (charge: (allocation: Allocation) => void) =>
  ({
    ...adapter,
    createDocument: () => {
      charge(ONE_NODE);
      return adapter.createDocument();
    },
    createDocumentFragment: () => {
      charge(ONE_NODE);
      return adapter.createDocumentFragment();
    },
    createElement: (...args) => {
      charge({ nodes: 1, attributes: args[2].length });
      return adapter.createElement(...args);
    },
    createCommentNode: (...args) => {
      charge(ONE_NODE);
      return adapter.createCommentNode(...args);
    },
    createTextNode: (...args) => {
      charge(ONE_NODE);
      return adapter.createTextNode(...args);
    },
    // These methods allocate internally without calling the wrapped constructors.
    insertText: (parent, text) => {
      const last = parent.children.at(-1);
      if (last === undefined || !isText(last)) {
        charge(ONE_NODE);
      }
      return adapter.insertText(parent, text);
    },
    insertTextBefore: (parent, text, reference) => {
      const previous = reference.prev;
      if (previous === null || !isText(previous)) {
        charge(ONE_NODE);
      }
      return adapter.insertTextBefore(parent, text, reference);
    },
    setDocumentType: (...args) => {
      charge(ONE_NODE);
      return adapter.setDocumentType(...args);
    },
    adoptAttributes: (...args) => {
      charge({ nodes: 0, attributes: args[1].length });
      return adapter.adoptAttributes(...args);
    },
  }) satisfies typeof adapter;

/**
 * Options of the HTML parser alone. The XML parser builds its tree without the
 * tree adapter that counts, so no option may choose it or another adapter.
 */
export type HtmlLoadOptions = Omit<
  CheerioOptions,
  "treeAdapter" | "xml" | "xmlMode"
> & {
  readonly treeAdapter?: never;
  readonly xml?: never;
  readonly xmlMode?: never;
};

type LoadChargedOptions = {
  readonly html: string;
  readonly options?: HtmlLoadOptions | undefined;
  readonly isDocument: boolean;
  /** Throws to stop the parse: parse5 has no other way. */
  readonly charge: (allocation: Allocation) => void;
};

const loadCharged = ({
  charge,
  html,
  isDocument,
  options,
}: LoadChargedOptions) => {
  // The budget bounds the DOM the publisher's markup builds. Cheerio keeps
  // this tree adapter for every later fragment it parses on the document
  // (`replaceWith(" ")` parses its string), and charging that work too
  // refused documents whose markup fits: AST validation alone parses one
  // fragment per `<br>` of a printed page.
  let parsingPublisherMarkup = true;
  const treeAdapter = chargedAdapter((allocation) => {
    if (parsingPublisherMarkup) {
      charge(allocation);
    }
  });
  const document = load(html, { ...options, treeAdapter }, isDocument);
  parsingPublisherMarkup = false;
  return document;
};

export const loadWithAllocationBudget = (
  html: string,
  maxDomAllocations: number,
) => {
  let allocations = 0;
  return Result.try({
    try: () =>
      loadCharged({
        html,
        isDocument: true,
        charge: ({ attributes, nodes }) => {
          allocations += nodes + attributes;
          if (allocations > maxDomAllocations) {
            // The catch below returns this value as the Result's error.
            throw new HtmlAllocationBudgetExceeded({
              message: "HTML exceeds the DOM allocation budget",
              maxDomAllocations,
            });
          }
        },
      }),
    catch: (cause) =>
      HtmlAllocationBudgetExceeded.is(cause)
        ? cause
        : new HtmlParseFailed({ message: "HTML parsing failed", cause }),
  });
};

type LoadWithNodeLimitOptions = Omit<LoadChargedOptions, "charge"> & {
  readonly maxNodes: number;
};

/**
 * `html` loaded, and how many nodes the parser built for it. Each is counted
 * before it is built, so no tree grows past `maxNodes`.
 */
export const loadWithNodeLimit = ({
  maxNodes,
  ...options
}: LoadWithNodeLimitOptions) => {
  let nodes = 0;
  return Result.try({
    try: () => {
      const $ = loadCharged({
        ...options,
        charge: (allocation) => {
          nodes += allocation.nodes;
          if (nodes > maxNodes) {
            // The catch below returns this value as the Result's error.
            throw new HtmlNodeLimitExceeded({
              message: "HTML exceeds the DOM node limit",
              maxNodes,
            });
          }
        },
      });
      return { $, nodes };
    },
    catch: (cause) =>
      HtmlNodeLimitExceeded.is(cause)
        ? cause
        : new HtmlParseFailed({ message: "HTML parsing failed", cause }),
  });
};
