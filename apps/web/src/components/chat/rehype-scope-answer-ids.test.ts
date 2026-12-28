import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { Element, Root } from "hast";
import { defaultRehypePlugins } from "streamdown";

import { assertProperty } from "@stll/property-testing";

import { rehypeCodeFirstLine } from "@/components/chat/rehype-code-first-line";
import { rehypeMarkdownSourceOffsets } from "@/components/chat/rehype-markdown-source-offsets";
import {
  ANSWER_ID_PREFIX,
  answerBaseRehypePlugins,
  rehypeScopeAnswerIds,
} from "@/components/chat/rehype-scope-answer-ids";
import type { AnswerTreeExtent } from "@/components/chat/rehype-scope-answer-ids";

const element = (
  tagName: string,
  properties: Element["properties"],
  children: Element["children"] = [],
): Element => ({ type: "element", tagName, properties, children });

const answerName = fc.constantFrom(
  "terms",
  "České právo",
  "القانون المدني",
  "民法 条文",
);

describe("answer id scoping", () => {
  test("hash links that name no answer element keep their app meaning", () => {
    // Citation links share the hash syntax but address the app, not the page.
    const tree: Root = {
      type: "root",
      children: [
        element("a", { href: "#folio:seq-0007" }),
        element("a", { href: "#stella-entity=abc" }),
        element("a", { href: "#malformed%ZZ" }),
        element("span", { id: "folio:other" }),
      ],
    };
    const before = structuredClone(tree);
    rehypeScopeAnswerIds("answer")(tree);
    expect(tree.children.slice(0, 3)).toEqual(before.children.slice(0, 3));
    expect(tree.children.at(3)).toEqual(
      element("span", { id: `${ANSWER_ID_PREFIX}folio:other` }),
    );
  });

  test("encoded hash links resolve to every declared answer name", async () => {
    await assertProperty(
      "encoded hash links resolve to every declared answer name",
      fc.property(answerName, (name) => {
        const tree: Root = {
          type: "root",
          children: [
            element("h2", { id: name }),
            element("a", { href: `#${encodeURIComponent(name)}` }),
          ],
        };

        rehypeScopeAnswerIds("answer")(tree);

        expect(tree.children).toEqual([
          element("h2", { id: `${ANSWER_ID_PREFIX}${name}` }),
          element("a", {
            href: `#${encodeURIComponent(`${ANSWER_ID_PREFIX}${name}`)}`,
          }),
        ]);
      }),
    );
  });

  test("names, their links and ARIA references move together, once", () => {
    const tree: Root = {
      type: "root",
      children: [
        element("h2", { id: "terms" }),
        element("a", { href: "#terms", ariaDescribedBy: ["terms", "page"] }),
        element("li", { id: `${ANSWER_ID_PREFIX}fn-1` }),
        element("a", { href: `#${ANSWER_ID_PREFIX}fn-1` }),
      ],
    };
    rehypeScopeAnswerIds("answer")(tree);
    const scopedOnce = structuredClone(tree);
    expect(tree.children).toEqual([
      element("h2", { id: `${ANSWER_ID_PREFIX}terms` }),
      element("a", {
        href: `#${ANSWER_ID_PREFIX}terms`,
        ariaDescribedBy: [`${ANSWER_ID_PREFIX}terms`, "page"],
      }),
      element("li", { id: `${ANSWER_ID_PREFIX}fn-1` }),
      element("a", { href: `#${ANSWER_ID_PREFIX}fn-1` }),
    ]);
    rehypeScopeAnswerIds("answer")(tree);
    expect(tree).toEqual(scopedOnce);
  });

  test("sanitizer-prefixed ids keep their unprefixed links", () => {
    // The sanitizer prefixes every id, footnote ids a second time, and leaves
    // the links that point at them as written.
    const tree: Root = {
      type: "root",
      children: [
        element("h2", { id: `${ANSWER_ID_PREFIX}terms` }),
        element("a", { href: "#terms", ariaLabelledBy: ["terms"] }),
        element("li", { id: `${ANSWER_ID_PREFIX}${ANSWER_ID_PREFIX}fn-1` }),
        element("a", { href: `#${ANSWER_ID_PREFIX}fn-1` }),
        element("a", { href: "#stella-decision=abc" }),
      ],
    };
    rehypeScopeAnswerIds("answer")(tree);
    expect(tree.children).toEqual([
      element("h2", { id: `${ANSWER_ID_PREFIX}terms` }),
      element("a", {
        href: `#${ANSWER_ID_PREFIX}terms`,
        ariaLabelledBy: [`${ANSWER_ID_PREFIX}terms`],
      }),
      element("li", { id: `${ANSWER_ID_PREFIX}fn-1` }),
      element("a", { href: `#${ANSWER_ID_PREFIX}fn-1` }),
      element("a", { href: "#stella-decision=abc" }),
    ]);
  });

  test("only a whole answer takes the prefix off a link whose target it lacks", () => {
    const href = `#${ANSWER_ID_PREFIX}terms`;
    const linked = (extent: AnswerTreeExtent) => {
      const tree: Root = {
        type: "root",
        children: [element("a", { href })],
      };
      rehypeScopeAnswerIds(extent)(tree);
      return tree.children;
    };
    expect(linked("answer")).toEqual([element("a", { href: "#terms" })]);
    // The target may be in another block of the same answer.
    expect(linked("block")).toEqual([element("a", { href })]);
  });

  test("editable answers stamp sanitized nodes before hardening and retain every default plugin", () => {
    const plugins = answerBaseRehypePlugins("answer", true);
    const stamp = plugins.indexOf(rehypeMarkdownSourceOffsets);
    expect(stamp).toBeGreaterThan(0);
    expect(plugins[stamp - 1]).toBe(defaultRehypePlugins["sanitize"]);
    expect(
      plugins
        .slice(stamp + 1)
        .some((plugin) => plugin === defaultRehypePlugins["harden"]),
    ).toBe(true);
    expect(
      plugins.filter((plugin) => plugin !== rehypeMarkdownSourceOffsets),
    ).toEqual(answerBaseRehypePlugins("answer"));
  });

  test("the answer chain prepares code blocks, keeps every Streamdown plugin, then scopes answer ids", () => {
    const plugins = answerBaseRehypePlugins("answer");
    expect(plugins).toEqual([
      rehypeCodeFirstLine,
      ...Object.values(defaultRehypePlugins),
      [rehypeScopeAnswerIds, "answer"],
    ]);
    // Streamdown swaps in its whole-answer fragment lookup only for this exact
    // plugin.
    const fragmentRewrite = defaultRehypePlugins["undoubleClobberPrefix"];
    expect(fragmentRewrite).toBeDefined();
    expect(plugins.some((plugin) => plugin === fragmentRewrite)).toBe(true);
  });
});
