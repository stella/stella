import { describe, expect, test } from "bun:test";
import type { Element, Root } from "hast";

import { rehypeWideAnswerBlocks } from "@/components/chat/answer-wide-blocks";

const element = (
  tagName: string,
  children: Element["children"] = [],
): Element => ({ type: "element", tagName, properties: {}, children });

const isFrame = (node: Root["children"][number] | undefined) =>
  node?.type === "element" && node.properties["dataAnswerWideBlock"] === "";

describe("wide answer blocks", () => {
  test("frames a table at the top of the answer, keeping it as it was", () => {
    const table = element("table", [element("tbody")]);
    const tree: Root = { type: "root", children: [table] };
    rehypeWideAnswerBlocks()(tree);
    const [frame] = tree.children;
    expect(isFrame(frame)).toBe(true);
    expect(frame?.type === "element" ? frame.tagName : undefined).toBe("div");
    expect(frame?.type === "element" ? frame.children : []).toEqual([table]);
  });

  // Streamdown renders the `pre` as a `div` keeping its properties, so the
  // marked fence is the frame and its code block or diagram the only child.
  test("marks a fenced block at the top as its own frame, keeping its properties and children", () => {
    const code = element("code");
    const fence: Element = {
      type: "element",
      tagName: "pre",
      properties: { dataSdAnimate: true },
      children: [code],
    };
    const tree: Root = { type: "root", children: [fence] };
    rehypeWideAnswerBlocks()(tree);
    const [frame] = tree.children;
    expect(isFrame(frame)).toBe(true);
    expect(frame).toMatchObject({
      tagName: "pre",
      properties: { dataSdAnimate: true },
      children: [code],
    });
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
