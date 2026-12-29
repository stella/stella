import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  droppedBreaksIn,
  PUBLISHER_BREAK,
  publisherCellText,
  replacePublisherBreaks,
} from "@stll/case-law-parsers/publisher-cell-text";
import { visibleHtmlText } from "@stll/case-law-parsers/visible-html-text";
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import type { AnyNode } from "@stll/html/nodes";
import { assertProperty } from "@stll/property-testing";

/** A word in any script: letters only, so a join is a different word. */
const word = fc
  .array(
    fc.constantFrom(
      ...Array.from("abcdefghžčřšěýáíéúůňťďóABCDŽČŘŠĚÝÁĆŁŚŻőűäöüßαβγδабвгд"),
    ),
    {
      minLength: 1,
      maxLength: 8,
    },
  )
  .map((letters) => letters.join(""));

/** How publishers write a break, with and without whitespace around it. */
const breakMarkup = fc.constantFrom(
  "<br>",
  "<br/>",
  "<br />",
  "<BR>",
  " <br> ",
  "<br>\n",
  "<br><br>",
);

/** A wrapper the cell's words may sit in, as publishers nest them. */
const wrapper = fc.constantFrom("", "span", "b", "i", "font", "a");

const wrap = (tag: string, html: string): string =>
  tag === "" ? html : `<${tag}>${html}</${tag}>`;

test("words a publisher separates with a break are never joined", async () => {
  await assertProperty(
    "words a publisher separates with a break are never joined",
    fc.property(
      // Each word after the first follows its own break.
      fc.tuple(word, wrapper),
      fc.array(fc.tuple(breakMarkup, word, wrapper), {
        minLength: 1,
        maxLength: 7,
      }),
      ([firstText, firstTag], rest) => {
        const words = [firstText, ...rest.map(([, text]) => text)];
        const html = `${wrap(firstTag, firstText)}${rest
          .map(([br, text, tag]) => `${br}${wrap(tag, text)}`)
          .join("")}`;
        const $ = load(`<table><tr><td>${html}</td></tr></table>`);
        const cell = $("td");
        // The fault this guards: where a break has no whitespace around it,
        // Cheerio's own reading joins the words on either side.
        if (rest.some(([br]) => !/\s/u.test(br))) {
          expect(cell.text().trim().split(/\s+/u)).not.toEqual(words);
        }
        const lines = publisherCellText(cell)
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "");
        expect(lines).toEqual(words);
      },
    ),
    { numRuns: 200 },
  );
});

/** Markup mixing text, breaks, blocks, scripts and styles at any depth. */
const cellTree: fc.Arbitrary<string> = fc.letrec<{ node: string }>((tie) => ({
  node: fc.oneof(
    { maxDepth: 4, depthSize: "small" },
    fc.constantFrom("a", "č ", " ", "\n", "&amp;", "x<br>y", "<br/>", "q<br>"),
    fc.constant("<!-- note -->"),
    fc
      .tuple(
        fc.constantFrom("div", "p", "li", "span", "script", "style"),
        fc.array(tie("node"), { maxLength: 4 }),
      )
      .map(([tag, children]) => `<${tag}>${children.join("")}</${tag}>`),
  ),
})).node;

test("publisher cell text reads what the clone-and-replace copies read", async () => {
  // The copies this owner replaced: clone the cell, replace every break with a
  // newline, put a newline after each line-ending block, then read the
  // visible text. The owner must agree on every tree, so moving a reader onto
  // it changes no stored text.
  const cloneAndReplace = (
    el: cheerio.Cheerio<AnyNode>,
    lineEndingTags: readonly string[],
  ): string => {
    const copy = el.clone();
    copy.find("br").replaceWith("\n");
    if (lineEndingTags.length > 0) {
      copy.find(lineEndingTags.join(", ")).after("\n");
    }
    return visibleHtmlText(copy);
  };
  await assertProperty(
    "publisher cell text reads what the clone-and-replace copies read",
    fc.property(
      fc.array(cellTree, { maxLength: 5 }),
      fc.subarray(["p", "div", "li"]),
      (children, lineEndingTags) => {
        const $ = load(`<div id="cell">${children.join("")}</div>`);
        const cell = $("#cell");
        const before = $.html();
        expect(publisherCellText(cell, { lineEndingTags })).toBe(
          cloneAndReplace(cell, lineEndingTags),
        );
        // A reader may walk the same cell again afterwards.
        expect($.html()).toBe(before);
      },
    ),
    { numRuns: 300 },
  );
});

test("replaced breaks become the word boundary the caller asks for", () => {
  const $ = load("<p>Ekonomická<br>nevhodnost<br/>odstranění</p>");
  replacePublisherBreaks($.root(), PUBLISHER_BREAK.SPACE);
  expect($("p").text()).toBe("Ekonomická nevhodnost odstranění");
  const lines = load("<p>Analytická právní věta<br><br>Osoba</p>");
  replacePublisherBreaks(lines.root(), PUBLISHER_BREAK.LINE);
  expect(lines("p").text()).toBe("Analytická právní věta\n\nOsoba");
});

test("a word joined across a source break is found in any script", async () => {
  await assertProperty(
    "a word joined across a source break is found in any script",
    fc.property(
      word,
      word,
      fc.constantFrom("<br>", "<br/>", "<br><br>"),
      (left, right, br) => {
        const source = `${left}${br}${right}`;
        expect(
          droppedBreaksIn(
            [source],
            [{ field: "abstract", value: `x ${left}${right} y` }],
          ),
        ).toEqual([{ field: "abstract", joined: `${left}${right}` }]);
        expect(
          droppedBreaksIn(
            [source],
            [{ field: "abstract", value: `x ${left}\n${right} y` }],
          ),
        ).toEqual([]);
      },
    ),
    { numRuns: 200 },
  );
});

test("words joined across consecutive source breaks are found as one", async () => {
  await assertProperty(
    "words joined across consecutive source breaks are found as one",
    fc.property(word, word, word, (first, second, third) => {
      const source = `${first}<br>${second}<br/>${third}`;
      const all = `${first}${second}${third}`;
      expect(
        droppedBreaksIn([source], [{ field: "abstract", value: `x ${all} y` }]),
      ).toEqual([{ field: "abstract", joined: all }]);
      expect(
        droppedBreaksIn(
          [source],
          [{ field: "abstract", value: `x ${first}\n${second}${third} y` }],
        ),
      ).toEqual([{ field: "abstract", joined: `${second}${third}` }]);
    }),
    { numRuns: 200 },
  );
});

test("a join the publisher prints itself is not a dropped break", () => {
  const source = "<p>McDonald<br>Corp</p><p>McDonaldCorp holds the mark.</p>";
  expect(
    droppedBreaksIn([source], [{ field: "summary", value: "McDonaldCorp" }]),
  ).toEqual([]);
  // Whitespace around a break survives Cheerio's reading, so it joins nothing.
  expect(
    droppedBreaksIn(
      ["<p>věta <br> Osoba</p>"],
      [{ field: "abstract", value: "větaOsoba" }],
    ),
  ).toEqual([]);
  expect(
    droppedBreaksIn(
      ["<td>Analytická právní věta<br/><br/>Osoba, jejíž žaloba</td>"],
      [
        {
          field: "abstract",
          value: "Analytická právní větaOsoba, jejíž žaloba",
        },
      ],
    ),
  ).toEqual([{ field: "abstract", joined: "větaOsoba" }]);
  // Any part of the source may print the join as a word of its own.
  expect(
    droppedBreaksIn(
      ["<p>McDonald<br>Corp</p>", "<p>McDonaldCorp holds the mark.</p>"],
      [{ field: "summary", value: "McDonaldCorp" }],
    ),
  ).toEqual([]);
  // A longer word in markup is not the join printed on its own.
  expect(
    droppedBreaksIn(
      ["<a href='/větaOsobami'>věta<br>Osoba</a>"],
      [{ field: "abstract", value: "větaOsoba" }],
    ),
  ).toEqual([{ field: "abstract", joined: "větaOsoba" }]);
});
