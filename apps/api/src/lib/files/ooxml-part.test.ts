import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { SaxesParser } from "saxes";

import { assertProperty } from "@stll/property-testing";

import {
  attributeOf,
  editPart,
  insertion,
  PACKAGE_LISTS,
  type PartElement,
  partElementText,
  readPackageList,
  readPartElements,
  removal,
} from "./ooxml-part";

type ReadElement = {
  name: string;
  attributes: Record<string, string>;
  text: string;
};

/** The same elements as another XML reader sees them, in document order. */
const readWithOracle = (xml: string): ReadElement[] => {
  const read: ReadElement[] = [];
  const open: ReadElement[] = [];
  const parser = new SaxesParser();
  parser.on("opentag", ({ name, attributes }) => {
    const element = { name, attributes: { ...attributes }, text: "" };
    read.push(element);
    open.push(element);
  });
  const addText = (text: string) => {
    const element = open.at(-1);
    if (element !== undefined) {
      element.text += text;
    }
  };
  parser.on("text", addText);
  parser.on("cdata", addText);
  parser.on("closetag", () => {
    open.pop();
  });
  parser.write(xml).close();
  return read;
};

const readAll = (xml: string): PartElement[] =>
  readPartElements(xml, () => true) ?? [];

const name = fc.constantFrom("a", "b", "w:t", "op:property");
const quoted = fc.constantFrom(
  '"1"',
  "'say \"x\"'",
  '"a > b"',
  '"/"',
  '"A &amp; B"',
  "'&#x73;tl'",
);
const attributes = fc
  .uniqueArray(fc.constantFrom("Id", "name", "w:name", "Type"), {
    maxLength: 3,
  })
  .chain((names) =>
    fc.tuple(
      ...names.map((attribute) =>
        fc
          .tuple(
            fc.constantFrom(" ", "\n  "),
            fc.constantFrom("=", " = "),
            quoted,
          )
          .map(([gap, equals, value]) => `${gap}${attribute}${equals}${value}`),
      ),
    ),
  )
  .map((parts) => parts.join(""));
const text = fc.constantFrom(
  "",
  "text",
  "5 &gt; 4 &amp; 3",
  "<![CDATA[<b>]]>",
  "<!-- <b> -->",
  "\n",
);
const { element } = fc.letrec<{ element: string }>((tie) => ({
  element: fc
    .tuple(name, attributes, fc.boolean())
    .chain(([tag, written, isEmpty]) =>
      isEmpty
        ? fc.constantFrom(`<${tag}${written}/>`, `<${tag}${written} />`)
        : fc
            .array(fc.oneof({ maxDepth: 3 }, text, tie("element")), {
              maxLength: 4,
            })
            .map((inner) => `<${tag}${written}>${inner.join("")}</${tag}>`),
    ),
}));

describe("reading a part", () => {
  test("elements, their attributes and their text match another XML reader", () => {
    assertProperty(
      "elements, their attributes and their text match another XML reader",
      fc.property(element, (xml) => {
        const elements = readAll(xml);
        expect(
          elements.map((read) => ({
            name: read.name,
            attributes: Object.fromEntries(
              Object.keys(read.attributes).map((attribute) => [
                attribute,
                attributeOf(read, attribute),
              ]),
            ),
            text: partElementText(xml, read),
          })),
        ).toEqual(readWithOracle(xml));
      }),
      { numRuns: 300 },
    );
  });

  test("an element's range holds the element and its content", () => {
    assertProperty(
      "an element's range holds the element and its content",
      fc.property(element, (xml) => {
        for (const read of readAll(xml)) {
          const { start, contentStart, contentEnd, end } = read;
          const whole = xml.slice(start, end);
          expect(readAll(whole).at(0)?.name).toBe(read.name);
          const content = xml.slice(contentStart, contentEnd);
          expect(whole.endsWith(`${content}</${read.name}>`)).toBe(
            contentStart !== end,
          );
        }
      }),
      { numRuns: 300 },
    );
  });

  test("a part that is not XML is not read", () => {
    for (const xml of ["<a>", "<a></b>", "<!DOCTYPE a><a/>", '<a b="1>']) {
      expect(readPartElements(xml, () => true)).toBeNull();
    }
  });
});

describe("editing a part", () => {
  test("text added to an element is its content, whatever tag it has", () => {
    assertProperty(
      "text added to an element is its content, whatever tag it has",
      fc.property(
        element,
        fc.nat(),
        fc.constantFrom("start" as const, "end" as const),
        (xml, choice, at) => {
          const elements = readAll(xml);
          const index = choice % elements.length;
          const into = elements[index];
          if (into === undefined) {
            return;
          }
          const edited = editPart(xml, [
            insertion({ xml, into, at, text: "<added/>" }),
          ]);
          const before = readWithOracle(xml).map((read) => read.name);
          const after = readWithOracle(edited).map((read) => read.name);
          expect(after.filter((read) => read !== "added")).toEqual(before);
          expect(after).toHaveLength(before.length + 1);
          if (at === "start") {
            expect(after[index + 1]).toBe("added");
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("removed elements leave the rest as it was written", () => {
    const xml = '<a> <b x="1>"/>one<c/>\n<b>two</b> </a>';
    const removed = readAll(xml).filter((read) => read.name === "b");
    expect(editPart(xml, removed.map(removal))).toBe("<a> one<c/>\n </a>");
  });
});

describe("package lists", () => {
  test("only the items of the root are read, under any prefix", () => {
    const list = readPackageList(
      '<p:Relationships xmlns:p="u"><p:Relationship Id="1"/><!-- <p:Relationship Id="2"/> --><p:other><p:Relationship Id="3"/></p:other></p:Relationships>',
      PACKAGE_LISTS.relationships,
    );
    expect(list?.items.map((item) => attributeOf(item, "Id"))).toEqual(["1"]);
  });

  test("another root is not the list", () => {
    expect(readPackageList("<Types/>", PACKAGE_LISTS.relationships)).toBeNull();
    expect(
      readPackageList(
        '<Other><Relationship Id="1"/></Other>',
        PACKAGE_LISTS.relationships,
      ),
    ).toBeNull();
  });
});
