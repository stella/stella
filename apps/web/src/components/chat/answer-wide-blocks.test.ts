import { describe, expect, test } from "bun:test";
import type { Element, Root } from "hast";

import { rehypeWideAnswerBlocks } from "@/components/chat/answer-wide-blocks";

const element = (
  tagName: string,
  children: Element["children"] = [],
): Element => ({ type: "element", tagName, properties: {}, children });

const isFrame = (node: Root["children"][number] | undefined) =>
  node?.type === "element" &&
  node.tagName === "div" &&
  node.properties["dataAnswerWideBlock"] === "";

describe("wide answer blocks", () => {
  test("frames a table and a fenced block at the top of the answer, keeping them as they were", () => {
    const table = element("table", [element("tbody")]);
    const fence = element("pre", [element("code")]);
    const tree: Root = { type: "root", children: [table, fence] };
    rehypeWideAnswerBlocks()(tree);
    expect(tree.children.map(isFrame)).toEqual([true, true]);
    expect(
      tree.children.map((node) =>
        node.type === "element" ? node.children : [],
      ),
    ).toEqual([[table], [fence]]);
  });

  test("leaves text and blocks nested in a list item or quotation in place", () => {
    const nestedTable = element("table");
    const nestedFence = element("pre");
    const list = element("ol", [element("li", [nestedTable])]);
    const quote = element("blockquote", [nestedFence]);
    const paragraph = element("p", [{ type: "text", value: "Lhůta" }]);
    const tree: Root = {
      type: "root",
      children: [paragraph, { type: "text", value: "\n" }, list, quote],
    };
    const before = structuredClone(tree);
    rehypeWideAnswerBlocks()(tree);
    expect(tree).toEqual(before);
  });
});
