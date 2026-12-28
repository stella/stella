import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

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
const MARKS: readonly string[] = ["1", "2", "3", "*", "†"];
const document = (mark: fc.Arbitrary<string | null>) =>
  fc.record({
    marks: fc.array(mark, { minLength: 1, maxLength: 5 }),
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
type Generated =
  ReturnType<typeof document> extends fc.Arbitrary<infer T> ? T : never;

type Expected = { readonly linked: [string, string][]; readonly text: string };

const expected = ({ marks, calls }: Generated): Expected => {
  const linked: [string, string][] = [];
  const words: string[] = ["Held"];
  for (const [index, call] of calls.entries()) {
    const note =
      call.kind === "id" ? call.note % marks.length : marks.indexOf(call.mark);
    const mark = call.kind === "id" ? (marks[note] ?? "1") : call.mark;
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
      return ` w${index}<a class="footnote" href="#fn${note + 1}" id="fn${note + 1}_ref">${marks[note] ?? "1"}</a>`;
    })
    .join("");
  const notes = marks
    .map((mark, index) =>
      mark === null
        ? `<footnote id="fn${index + 1}"><p>Note ${index}.</p></footnote>`
        : `<div class="footnote" id="fn${index + 1}" label="${mark}"><a class="footnote" href="#fn${index + 1}_ref">${mark}</a><p>Note ${index}.</p></div>`,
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
      return ` w${index}<sup id="r${index}"><a href="#n${note + 1}">${marks[note] ?? "1"}</a></sup>`;
    })
    .join("");
  const notes = marks
    .map(
      (mark, index) =>
        `<div class="footnote" id="n${index + 1}" label="${mark ?? panic("HTML notes require a generated label")}"><p>Note ${index}.</p></div>`,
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
    generated.marks.filter(
      (mark, index) => mark !== null && !calledNotes.has(`#o1-fn${index + 1}`),
    ).length,
  );
};

test(
  "Harvard XML links each call that names exactly one note, and no other",
  async () => {
    await assertProperty(
      "Harvard XML links each call that names exactly one note, and no other",
      fc.property(
        document(fc.option(fc.constantFrom(...MARKS))),
        (generated) => {
          assertCalls(
            parseHarvardXml({
              text: xmlOf(generated),
              prefix: "o1",
              rowType: "020lead",
              budget: createTextBudget(),
            }),
            generated,
          );
        },
      ),
    );
  },
  propertyTestTimeout(10_000),
);

test(
  "CourtListener HTML links each call that names exactly one note, and no other",
  async () => {
    await assertProperty(
      "CourtListener HTML links each call that names exactly one note, and no other",
      fc.property(document(fc.constantFrom(...MARKS)), (generated) => {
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

const harvard = (text: string) =>
  parseHarvardXml({
    text,
    prefix: "o1",
    rowType: "020lead",
    budget: createTextBudget(),
  });
const html = (text: string) =>
  COURTLISTENER_HTML_PARSERS.html_with_citations({
    text,
    prefix: "o1",
    rowType: "020lead",
    budget: createTextBudget(),
  });
const readCalls = (parsed: FormatParse) => {
  if (parsed.status !== "parsed") {
    return panic(`Expected a parse, got ${parsed.status}`);
  }
  const blocks = parsed.text.units.flatMap((unit) => [...unit.blocks]);
  const body = blocks.find(
    (block) => block.type === "paragraph" && block.note === undefined,
  );
  return {
    links: body?.type === "paragraph" ? linksOf(body.inlines) : [],
    text: body?.plainText,
    counts: parsed.text.counts.noteCalls,
  };
};

describe("note calls the markup nests or hides", () => {
  test("a call inside another call is one call", () => {
    const read = readCalls(
      harvard(
        '<opinion type="majority"><p>Held<a class="footnote" href="#fn1"><footnotemark>1</footnotemark></a></p><div class="footnote" id="fn1" label="1"><p>Note.</p></div></opinion>',
      ),
    );
    expect(read.links).toEqual([["#o1-fn1", "1"]]);
    expect(read.counts.linked).toBe(1);
  });

  test("a note's raised mark is its id even when a backlink held it", () => {
    const read = readCalls(
      html(
        '<div class="opinion"><p>Held<a id="ref1" href="#fn1">1</a></p><div class="footnote"><a href="#ref1"><sup id="fn1">1</sup></a><p>Note text.</p></div></div>',
      ),
    );
    expect(read.links).toEqual([["#o1-fn1", "1"]]);
  });

  test("a note inside a table cell does not compete with a real note", () => {
    const read = readCalls(
      harvard(
        '<opinion type="majority"><p>Held<footnotemark>1</footnotemark></p><table><tr><td><footnote label="1"><p>In table.</p></footnote></td></tr></table><footnote label="1"><p>Real note.</p></footnote></opinion>',
      ),
    );
    expect(read.links).toEqual([["#o1-fn1", "1"]]);
    expect(read.counts.ambiguous).toBe(0);
  });

  test("a call holding only a page marker links nothing and keeps the text", () => {
    const read = readCalls(
      html(
        '<div class="opinion"><p>Held <a href="#fn1"><span class="star-pagination">*12</span></a></p><div class="footnote" id="fn1" label="1"><p>Note.</p></div></div>',
      ),
    );
    expect(read.links).toEqual([]);
    expect(read.text).toBe("Held");
  });

  test("notes in script content are not notes", () => {
    const read = readCalls(
      harvard(
        '<opinion type="majority"><script><footnote label="1"><p>Ignored.</p></footnote></script><p>Held<footnotemark>1</footnotemark></p><footnote label="1"><p>Real note.</p></footnote></opinion>',
      ),
    );
    expect(read.links).toEqual([["#o1-fn1", "1"]]);
  });

  test("a call the walk never prints is not counted as unanchored", () => {
    const read = readCalls(
      html(
        '<div class="opinion"><p>Held<a href="#fn1"></a> again<a href="#fn1">1</a></p><div class="footnote" id="fn1" label="1"><p>Note.</p></div></div>',
      ),
    );
    expect(read.counts.unanchored).toBe(0);
    expect(read.counts.linked).toBe(1);
  });

  test("an outer note's backlinks do not take a nested note's ids", () => {
    const read = readCalls(
      html(
        '<div class="opinion"><p>Held<a id="ref2" href="#fn2">2</a></p><div class="footnote"><p>Outer</p><div class="footnote"><a href="#ref2"><sup id="fn2">2</sup></a><p>Inner</p></div></div></div>',
      ),
    );
    expect(read.links.map(([, mark]) => mark)).toEqual(["2"]);
  });

  test("a link around whole paragraphs leaves the calls inside them", () => {
    const read = readCalls(
      harvard(
        '<opinion type="majority"><a class="footnote" href="#fn1"><p>Held<footnotemark>1</footnotemark></p></a><div class="footnote" id="fn1" label="1"><p>Note.</p></div></opinion>',
      ),
    );
    expect(read.links).toEqual([["#o1-fn1", "1"]]);
  });

  test("a nested note answers for its own raised mark", () => {
    const read = readCalls(
      html(
        '<div class="opinion"><p>Held<a href="#fn2">2</a></p><div class="footnote" id="fn1" label="1"><p>Outer</p><div class="footnote" label="2"><sup id="fn2">2</sup><p>Inner</p></div></div></div>',
      ),
    );
    expect(read.counts.ambiguous).toBe(0);
    expect(read.links.map(([, mark]) => mark)).toEqual(["2"]);
  });
});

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

test("a note whose raised return ends a paragraph owns the following block", () => {
  for (const parse of Object.values(COURTLISTENER_HTML_PARSERS)) {
    for (const tag of [
      "blockquote",
      "p",
      "div",
      "pre",
      "section",
      "h2",
      "address",
      "ul",
      "ol",
      "dl",
      "article",
      "aside",
      "footer",
      "header",
      "main",
      "center",
    ]) {
      for (const mark of [...MARKS, "5", "12", "‡"]) {
        for (const end of ["</p>", ""]) {
          const parsed = parse({
            text: `<p>Held<sup id="r"><a href="#n">${mark}</a></sup></p>
          <p><footnote_body><sup id="n"><a href="#r">${mark}</a></sup>${end}
          <${tag}>Note body.</${tag}></footnote_body>`,
            prefix: "o1",
            rowType: "020lead",
            budget: createTextBudget(),
          });
          expect(parsed.status).toBe("parsed");
          if (parsed.status === "parsed") {
            const blocks = parsed.text.units.flatMap((unit) => unit.blocks);
            const last = blocks.at(-1);
            expect(last?.type === "paragraph" && last.note?.label).toBe(mark);
            expect(blocks.at(-1)?.anchorId).toBe("o1-fn1");
            expect(parsed.text.counts.noteCalls.linked).toBe(1);
          }
        }
      }
    }
  }
});
test("raised ids inside prose need their own matching return", () => {
  for (const mark of ["1", "2"]) {
    const parsed = COURTLISTENER_HTML_PARSERS.html({
      text: `<p>Held<a id="r" href="#exp">${mark}</a></p><div class="footnote" id="n" label="1"><p>x<sup id="exp">${mark}</sup></p></div>`,
      prefix: "o1",
      rowType: "020lead",
      budget: createTextBudget(),
    });
    expect(
      parsed.status === "parsed" && parsed.text.counts.noteCalls.linked,
    ).toBe(0);
  }
});
// timeout: walk three documents of 20,000 elements with source ranges.
test("long whitespace and repeated note labels stay bounded", () => {
  const n = 20_000;
  for (const text of [
    `<p><footnote_body><sup><a href="#r">1</a></sup>${" ".repeat(
      n,
    )}!</footnote_body>`,
    `<p>${"<footnotemark>1</footnotemark>".repeat(
      n,
    )}</p>${'<div class="footnote" label="1">Costs</div>'.repeat(n)}`,
    `<table><tr>${"<td>A</td>".repeat(n)}</tr></table>`,
  ]) {
    const budget = createTextBudget();
    const parsed = COURTLISTENER_HTML_PARSERS.html({
      text,
      prefix: "o1",
      rowType: "020lead",
      budget: { ...budget, recordRanges: true },
    });
    expect(parsed.status).toBe("parsed");
  }
}, 15_000);

test("duplicated destinations cannot supply reciprocal returns", () => {
  const note =
    '<footnote_body><sup id="n"><a href="#r">1</a></sup> Costs.</footnote_body>';
  const parsed = html(
    `<p>Held<sup id="r"><a href="#n">1</a></sup></p>${note}${note}`,
  );
  if (parsed.status !== "parsed") {
    panic("Missing notes");
  }
  expect(readCalls(parsed).links).toEqual([]);
  const text = parsed.text.units
    .flatMap((u) => u.blocks)
    .map((b) => b.plainText)
    .join("");
  expect(text.replace(/\s/gu, "")).toBe("Held11Costs.1Costs.");
});

for (const parse of [harvard, html]) {
  test(`${parse.name} handles repeated reciprocal returns`, () => {
    const back = '<a class="footnote" href="#r">1</a>';
    const body = '<p>Held<a class="footnote" id="r" href="#n">1</a></p>';
    const note = `<div class="footnote" id="n">${"<span></span>".repeat(40_000)}${back.repeat(40_000)}<p>Costs.</p></div>`;
    const parsed = parse(`<opinion>${body}${note}</opinion>`);
    expect(readCalls(parsed).counts.linked).toBe(1);
  });
}
