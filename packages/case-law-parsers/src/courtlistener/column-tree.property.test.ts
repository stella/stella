import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { load } from "@stll/html";
import type { AnyNode } from "@stll/html/nodes";
import { assertProperty } from "@stll/property-testing";

import { loadXml, rootOf, xmlNodesWithin } from "./column-tree";
import { createColumnWork } from "./column-work";
import { createTextBudget } from "./outcome";

const nodesOf = (xml: string): number => {
  const found: AnyNode[] = [rootOf(load(xml, { xml: true }))];
  for (const node of found) {
    if ("children" in node) {
      found.push(...node.children);
    }
  }
  return found.length;
};

const boundOf = (xml: string) => xmlNodesWithin(xml, Number.POSITIVE_INFINITY);

describe("the nodes of an XML text, counted before it is parsed", () => {
  test("no text builds more, however broken its markup", () => {
    const piece = fc.constantFrom(
      ..."< > / ! ? - [ ] & ; = \" ' a x".split(" "),
      " ",
      "\n",
      "<a>",
      "</a>",
      "<b/>",
      "</b>",
      "</ ",
      "</>",
      "<//",
      "<a t='>'>",
      "<!--",
      "-->",
      "<![CDATA[",
      "<![cdata[",
      "]]>",
      "<?p ",
      "?>",
      "<!DOCTYPE a>",
      "&amp;",
      "&#60;",
    );
    assertProperty(
      "no text builds more, however broken its markup",
      fc.property(
        fc.array(piece, { maxLength: 30 }).map((pieces) => pieces.join("")),
        (xml) => {
          expect(boundOf(xml)).toBeGreaterThanOrEqual(nodesOf(xml));
        },
      ),
      { numRuns: 2000 },
    );
  });

  test("a well-formed text builds that many", () => {
    const text = fc.constantFrom("", "x", " ", "a &gt; b", "&lt;");
    const { body } = fc.letrec<{ body: string; part: string }>((tie) => ({
      body: fc
        .array(fc.tuple(tie("part"), text), { maxLength: 4 })
        .map((parts) => parts.flat().join("")),
      part: fc.oneof(
        { maxDepth: 4 },
        fc.constantFrom("<b/>", "<!--c-->", "<![CDATA[]]>", "<![CDATA[<x]]>"),
        fc.tuple(text, tie("body")).map((inner) => `<a>${inner.join("")}</a>`),
      ),
    }));
    assertProperty(
      "a well-formed text builds that many",
      fc.property(text, body, (before, after) => {
        // A `<` printed in CDATA counts, though it starts no node.
        const printed = after.split("<x").length - 1;
        const xml = before + after;
        expect(boundOf(xml)).toBe(nodesOf(xml) + printed);
      }),
      { numRuns: 500 },
    );
  });

  test.each([
    ["a text after every element", "<p/>x".repeat(900)],
    ["a text in and after every CDATA section", "<![CDATA[x]]>y".repeat(300)],
  ])("%s is refused unread", (_, text) => {
    const xml = `<opinion>${text}</opinion>`;
    expect(nodesOf(xml)).toBeGreaterThan(900);
    const work = createColumnWork(500);
    expect(loadXml(createTextBudget(work), xml)).toEqual({
      status: "over-limit",
      limit: "DOM_NODES",
    });
    expect(work.status).toBe("spent");
    // The number itself fits, and one less does not.
    const nodes = nodesOf(xml);
    expect(xmlNodesWithin(xml, nodes)).toBe(nodes);
    expect(xmlNodesWithin(xml, nodes - 1)).toBeNull();
  });
});
