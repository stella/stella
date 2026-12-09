import { expect, test } from "bun:test";
import fc from "fast-check";

import { parseHarvardXml } from "@stll/case-law-parsers/courtlistener/harvard-xml";
import { COURTLISTENER_HTML_PARSERS } from "@stll/case-law-parsers/courtlistener/html";
import {
  createTextBudget,
  type FormatParse,
} from "@stll/case-law-parsers/courtlistener/outcome";
import type { Inline } from "@stll/legal-ast/document-ast";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

/**
 * Generated opinions with notes and calls to them. The oracle reads the
 * generated document, never the parser: a call by id names one note; a call
 * by its printed mark names the notes printed with that mark, and links only
 * when exactly one is. Every other call keeps its words, unlinked.
 */
const MARKS = ["1", "2", "3", "*", "†"] as const;
const document = fc.record({
  marks: fc.array(fc.constantFrom(...MARKS), { minLength: 1, maxLength: 5 }),
  calls: fc.array(
    fc.oneof(
      fc.record({ kind: fc.constant("id" as const), note: fc.nat(4) }),
      fc.record({
        kind: fc.constant("mark" as const),
        mark: fc.constantFrom(...MARKS, "9"),
      }),
    ),
    { maxLength: 8 },
  ),
});
type Generated = typeof document extends fc.Arbitrary<infer T> ? T : never;

type Expected = { readonly linked: [string, string][]; readonly text: string };

const expected = ({ marks, calls }: Generated): Expected => {
  const linked: [string, string][] = [];
  const words: string[] = ["Held"];
  for (const [index, call] of calls.entries()) {
    const note =
      call.kind === "id"
        ? call.note % marks.length
        : marks.indexOf(call.mark as (typeof MARKS)[number]);
    const mark = call.kind === "id" ? (marks[note] ?? "") : call.mark;
    const unique =
      call.kind === "id" ||
      marks.filter((printed) => printed === call.mark).length === 1;
    if (note >= 0 && unique) {
      linked.push([`#o1-fn${note + 1}`, mark]);
    }
    words.push(`w${index}${mark}`);
  }
  return { linked, text: words.join(" ") };
};

const xmlOf = ({ marks, calls }: Generated): string => {
  const body = calls
    .map((call, index) => {
      if (call.kind === "mark") {
        return ` w${index}<footnotemark>${call.mark}</footnotemark>`;
      }
      const note = call.note % marks.length;
      return ` w${index}<a class="footnote" href="#fn${note + 1}" id="fn${note + 1}_ref">${marks[note]}</a>`;
    })
    .join("");
  const notes = marks
    .map(
      (mark, index) =>
        `<div class="footnote" id="fn${index + 1}" label="${mark}"><a class="footnote" href="#fn${index + 1}_ref">${mark}</a><p>Note ${index}.</p></div>`,
    )
    .join("");
  return `<opinion type="majority"><p>Held${body}</p>${notes}</opinion>`;
};

const htmlOf = ({ marks, calls }: Generated): string => {
  const body = calls
    .map((call, index) => {
      if (call.kind === "mark") {
        return ` w${index}<footnotemark>${call.mark}</footnotemark>`;
      }
      const note = call.note % marks.length;
      return ` w${index}<sup id="r${index}"><a href="#n${note + 1}">${marks[note]}</a></sup>`;
    })
    .join("");
  const notes = marks
    .map(
      (mark, index) =>
        `<div class="footnote" id="n${index + 1}" label="${mark}"><p>Note ${index}.</p></div>`,
    )
    .join("");
  return `<div class="opinion"><p>Held${body}</p>${notes}</div>`;
};

const linksOf = (inlines: readonly Inline[]): [string, string][] =>
  inlines.flatMap((node): [string, string][] => {
    if (node.type === "link") {
      return [[node.href, node.children.map(textOf).join("")]];
    }
    return "children" in node ? linksOf(node.children) : [];
  });
const textOf = (node: Inline): string => {
  if (node.type === "text") {
    return node.text;
  }
  return "children" in node ? node.children.map(textOf).join("") : "";
};

const assertCalls = (parsed: FormatParse, generated: Generated) => {
  expect(parsed.status).toBe("parsed");
  if (parsed.status !== "parsed") {
    return;
  }
  const blocks = parsed.text.units.flatMap((unit) => [...unit.blocks]);
  const body = blocks.find(
    (block) => block.type === "paragraph" && block.note === undefined,
  );
  const oracle = expected(generated);
  expect(body?.type).toBe("paragraph");
  if (body?.type !== "paragraph") {
    return;
  }
  expect(body.plainText).toBe(oracle.text);
  expect(linksOf(body.inlines)).toEqual(oracle.linked);
  const anchors = new Set(blocks.map((block) => block.anchorId));
  for (const [href] of linksOf(body.inlines)) {
    expect(anchors.has(href.slice(1))).toBe(true);
  }
  expect(parsed.text.counts.noteCalls.linked).toBe(oracle.linked.length);
  const calledNotes = new Set(oracle.linked.map(([href]) => href));
  expect(parsed.text.counts.noteCalls.uncalledNotes).toBe(
    generated.marks.length - calledNotes.size,
  );
};

test(
  "Harvard XML links each call that names exactly one note, and no other",
  () => {
    assertProperty(
      "Harvard XML links each call that names exactly one note, and no other",
      fc.property(document, (generated) => {
        assertCalls(
          parseHarvardXml({
            text: xmlOf(generated),
            prefix: "o1",
            rowType: "020lead",
            budget: createTextBudget(),
          }),
          generated,
        );
      }),
    );
  },
  propertyTestTimeout(10_000),
);

test(
  "CourtListener HTML links each call that names exactly one note, and no other",
  () => {
    assertProperty(
      "CourtListener HTML links each call that names exactly one note, and no other",
      fc.property(document, (generated) => {
        assertCalls(
          COURTLISTENER_HTML_PARSERS.html_with_citations({
            text: htmlOf(generated),
            prefix: "o1",
            rowType: "020lead",
            budget: createTextBudget(),
          }),
          generated,
        );
      }),
    );
  },
  propertyTestTimeout(10_000),
);

test("a publisher attribute named like the call mark links nothing", () => {
  const parsed = parseHarvardXml({
    text: '<opinion type="majority"><p>Held<span data-stll-note-call="1">1</span></p><footnote label="2"><p>Note.</p></footnote></opinion>',
    prefix: "o1",
    rowType: "020lead",
    budget: createTextBudget(),
  });
  expect(parsed.status).toBe("parsed");
  if (parsed.status === "parsed") {
    const blocks = parsed.text.units.flatMap((unit) => [...unit.blocks]);
    expect(
      blocks.flatMap((block) =>
        block.type === "paragraph" ? linksOf(block.inlines) : [],
      ),
    ).toEqual([]);
  }
});
