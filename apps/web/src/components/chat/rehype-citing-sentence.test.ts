import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { Element, ElementContent, Root } from "hast";

import { rehypeChatLinks } from "@stll/chat/link-markdown";
import { assertProperty } from "@stll/property-testing";

import type { ChatAnonRestoration } from "@/components/chat/chat-ui-tools-types";
import {
  carriesRestoredValue,
  rehypeAnonSpans,
} from "@/components/chat/rehype-anon-spans";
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

/** The sentence each link was given, with `pairs` restored in the answer. */
const sentencesWith = (
  pairs: readonly ChatAnonRestoration[],
  blocks: Element[],
) => {
  const tree: Root = { type: "root", children: blocks };
  rehypeAnonSpans(pairs)(tree);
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
const sentences = (...blocks: Element[]) => sentencesWith([], blocks);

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

// Every character `\s` matches, the ones a restored name may hold included.
const WHITESPACE = Array.from({ length: 0x1_00_00 }, (_, code) =>
  String.fromCodePoint(code),
).filter((character) => /\s/u.test(character));

/** Where Markdown ends a block or a cell inside a value, marker included. */
const BLOCK_BREAK = /\n+(?:- |1\. |> )?| \| /u;

describe("a value the chat withheld from its model", () => {
  test("stands in the sentence as its placeholder, whatever its spacing", () => {
    expect(WHITESPACE.length).toBeGreaterThan(20);
    for (const space of [...WHITESPACE, "  "]) {
      const original = `Jan${space}Novak`;
      const pairs = [{ original, placeholder: "[PERSON_1]" }];
      expect(
        sentencesWith(pairs, [
          element("p", [
            text(`The debt was acknowledged by ${original}. ${original} owes `),
            link(`what ${original} borrowed`),
            text(" ("),
            link("21 Cdo 1/2020"),
            text("). The rest differs."),
          ]),
        ]).map(([, sentence]) => sentence),
      ).toEqual([
        "[PERSON_1] owes what [PERSON_1] borrowed (21 Cdo 1/2020).",
        "[PERSON_1] owes what [PERSON_1] borrowed (21 Cdo 1/2020).",
      ]);
    }
  });

  test("offers no sentence where markup breaks it", () => {
    const pairs = [{ original: "Jan Novak", placeholder: "[PERSON_1]" }];
    expect(
      sentencesWith(pairs, [
        element("p", [
          element("strong", [text("Jan")]),
          text(" Novak owes the whole debt ("),
          link("21 Cdo 1/2020"),
          text(")."),
        ]),
      ]),
    ).toEqual([["21 Cdo 1/2020", undefined]]);
  });

  test("offers no sentence where a restored value names no placeholder", () => {
    expect(
      sentences(
        element("p", [
          element("stll-anon", [text("Jan Novak")]),
          text(" owes the whole debt ("),
          link("21 Cdo 1/2020"),
          text(")."),
        ]),
      ),
    ).toEqual([["21 Cdo 1/2020", undefined]]);
  });

  test("never reaches a sentence, over any name and any markup", async () => {
    const part = fc.string({
      unit: fc.constantFrom("a", "b", "N", "é", "ř", "1", "."),
      minLength: 1,
      maxLength: 4,
    });
    const joint = fc.oneof(
      fc.constantFrom(...WHITESPACE, "  ", "\r\n"),
      fc.constantFrom("\n\n", "\n- ", "\n1. ", "\n\n> ", " | "),
      fc.constantFrom("-", ".", ", ", "'", "’", "&", "/", "(", ")", "[", "$&"),
    );
    // Few parts, so names repeat, contain and overlap one another.
    const names = fc
      .tuple(
        fc.array(part, { minLength: 1, maxLength: 3 }),
        fc.array(joint, { minLength: 1, maxLength: 3 }),
      )
      .chain(([parts, joints]) =>
        fc.array(
          fc
            .tuple(
              fc.constantFrom(...parts),
              fc.constantFrom(...joints),
              fc.constantFrom(...parts),
            )
            .map((pieces) => pieces.join("")),
          { minLength: 1, maxLength: 4 },
        ),
      );
    let attributed = 0;
    await assertProperty(
      "a citing sentence never carries a restored value",
      fc.asyncProperty(
        names,
        fc.array(
          fc.record({
            name: fc.nat(3),
            next: fc.constantFrom(" owes this. ", " ", "", " and the seller "),
            markup: fc.constantFrom(
              "plain",
              "strong",
              "link",
              "broken",
              "blocks",
            ),
            respaced: fc.option(fc.constantFrom(...WHITESPACE), {
              nil: undefined,
            }),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        async (originals, uses) => {
          const pairs = originals.map((original, index) => ({
            original,
            placeholder: `[PERSON_${index + 1}]`,
          }));
          const cite = (): ElementContent[] => [
            text(" under "),
            link("21 Cdo 1/2020"),
            text("."),
          ];
          const blocks: Element[] = [];
          let children: ElementContent[] = [text("The buyer here owes ")];
          for (const { markup, name, next, respaced } of uses) {
            const original = originals[name % originals.length] ?? "";
            const written =
              respaced === undefined
                ? original
                : original.replaceAll(/\s+/gu, () => respaced);
            const pieces = written.split(BLOCK_BREAK);
            if (markup === "blocks" && pieces.length > 1) {
              // Every piece ends up beside a citation of its own.
              for (const [index, piece] of pieces.entries()) {
                if (index > 0) {
                  children.push(...cite());
                  blocks.push(element("p", children));
                  children = [];
                }
                children.push(text(piece));
              }
              children.push(text(` is what this seller claims${next}`));
            } else if (markup === "broken") {
              const half = Math.ceil(written.length / 2);
              children.push(
                element("em", [text(written.slice(0, half))]),
                text(written.slice(half) + next),
              );
            } else if (markup === "plain") {
              children.push(text(written + next));
            } else {
              children.push(
                markup === "link"
                  ? link(written)
                  : element("strong", [text(written)]),
                text(next),
              );
            }
          }
          children.push(...cite());
          blocks.push(element("p", children));
          const spaced = (value: string) => value.replaceAll(/\s+/gu, " ");
          for (const [, sentence] of sentencesWith(pairs, blocks)) {
            if (typeof sentence !== "string") {
              continue;
            }
            attributed += 1;
            expect(carriesRestoredValue(sentence, pairs)).toBe(false);
            const prose = sentence.split(/\[PERSON_\d\]/u);
            for (const original of originals) {
              for (const segment of prose) {
                expect(segment).not.toContain(original);
                expect(segment).not.toContain(spaced(original));
                const pieces = original.split(BLOCK_BREAK);
                for (const piece of pieces.length > 1 ? pieces : []) {
                  if (/[\p{L}\p{N}]/u.test(piece)) {
                    expect(segment).not.toContain(spaced(piece).trim());
                  }
                }
              }
            }
          }
        },
      ),
      { numRuns: 1000 },
    );
    // The property is about sentences that are sent, so some must be.
    expect(attributed).toBeGreaterThan(100);
  });
});
