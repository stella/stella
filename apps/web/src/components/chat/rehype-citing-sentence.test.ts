import { describe, expect, test } from "bun:test";
import type { Element, ElementContent, Root } from "hast";

import { rehypeChatLinks } from "@stll/chat/link-markdown";

import {
  CITING_SENTENCE_PROPERTY,
  rehypeCitingSentence,
} from "@/components/chat/rehype-citing-sentence";

const text = (value: string): ElementContent => ({ type: "text", value });
const element = (tagName: string, children: ElementContent[]): Element => ({
  type: "element",
  tagName,
  properties: {},
  children,
});
const link = (label: string) => element("a", [text(label)]);

/** The sentence each link was given. */
const sentences = (...blocks: Element[]) => {
  const tree: Root = { type: "root", children: blocks };
  rehypeChatLinks()(tree);
  rehypeCitingSentence()(tree);
  const found: [string, unknown][] = [];
  const walk = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") {
        continue;
      }
      if (child.tagName === "a") {
        const label = child.children.at(0);
        found.push([
          label?.type === "text" ? label.value : "",
          child.properties[CITING_SENTENCE_PROPERTY],
        ]);
      }
      walk(child);
    }
  };
  walk(tree);
  return found;
};

describe("the sentence a link is cited for", () => {
  test("each link gets its own sentence, a repeated reference included", () => {
    expect(
      sentences(
        element("p", [
          text("The period runs anew after acknowledgement ("),
          link("21 Cdo 1234/2020"),
          text("). A partial payment does "),
          element("strong", [text("not")]),
          text(" restart it, see "),
          link("21 Cdo 1234/2020"),
          text("."),
        ]),
      ),
    ).toEqual([
      [
        "21 Cdo 1234/2020",
        "The period runs anew after acknowledgement (21 Cdo 1234/2020).",
      ],
      [
        "21 Cdo 1234/2020",
        "A partial payment does not restart it, see 21 Cdo 1234/2020.",
      ],
    ]);
  });

  test("a full stop inside a reference ends no sentence", () => {
    expect(
      sentences(
        element("p", [
          text("Lhůta běží podle nálezu "),
          link("nález. Pl. ÚS 27/09"),
          text(" znovu od uznání."),
        ]),
      ),
    ).toEqual([
      [
        "nález. Pl. ÚS 27/09",
        "Lhůta běží podle nálezu nález. Pl. ÚS 27/09 znovu od uznání.",
      ],
    ]);
  });

  test("a citation standing alone after a sentence belongs to it", () => {
    expect(
      sentences(
        element("p", [
          text("Lhůta běží od uznání znovu. "),
          link("Pl. ÚS 27/09"),
          text("; "),
          link("I. ÚS 1234/20"),
        ]),
      ).map(([, sentence]) => sentence),
    ).toEqual([
      "Lhůta běží od uznání znovu. Pl. ÚS 27/09; I. ÚS 1234/20",
      "Lhůta běží od uznání znovu. Pl. ÚS 27/09; I. ÚS 1234/20",
    ]);
  });

  test("a bare list of citations has no sentence to check", () => {
    expect(
      sentences(
        element("p", [text("The limitation period runs anew.")]),
        element("ul", [
          element("li", [link("21 Cdo 1234/2020")]),
          element("li", [element("p", [text("See "), link("C-131/12")])]),
        ]),
      ),
    ).toEqual([
      ["21 Cdo 1234/2020", undefined],
      ["C-131/12", undefined],
    ]);
  });

  test("a sentence longer than a check judges is left out, never cut", () => {
    const [found] = sentences(
      element("p", [text("word ".repeat(500)), link("C-131/12")]),
    );
    expect(found).toEqual(["C-131/12", undefined]);
  });

  test("a link that is the assertion counts as the sentence's own words", () => {
    expect(
      sentences(
        element("p", [
          text("Costs were awarded in full. "),
          link("The appeal is dismissed."),
          text(" Interest runs, says the court, from "),
          link("the day of judgment"),
          text("."),
        ]),
      ).map(([, sentence]) => sentence),
    ).toEqual([
      "The appeal is dismissed.",
      "Interest runs, says the court, from the day of judgment.",
    ]);
    // Linking the citation in words is still only a citation.
    expect(
      sentences(
        element("li", [
          link("rozsudek Nejvyššího soudu sp. zn. 21 Cdo 1/2020"),
        ]),
      ).map(([, sentence]) => sentence),
    ).toEqual([undefined]);
  });
});
