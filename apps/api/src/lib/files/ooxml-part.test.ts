import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { SaxesParser } from "saxes";
import * as slimdom from "slimdom";

import { assertProperty } from "@stll/property-testing";

import {
  attributeOf,
  editPart,
  insertion,
  missingDeclarations,
  namespacedAttributeOf,
  PACKAGE_LISTS,
  type PartElement,
  partElementText,
  readContainerElements,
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
  "/",
  "/ 2 >",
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
  test("elements, their attributes and their text match another XML reader", async () => {
    await assertProperty(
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

  test("an element's range holds the element and its content", async () => {
    await assertProperty(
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

const WORD = "urn:word";
const LINK = "urn:link";

/** A part whose root binds two namespaces to prefixes of its own choice. */
const namespacedPart = fc
  .record({
    word: fc.constantFrom("w", "x", ""),
    link: fc.constantFrom("r", "rel"),
    rebound: fc.boolean(),
    between: fc.array(
      fc.constantFrom(
        "text",
        "p",
        "section",
        "section in a paragraph",
        "changed section",
        "comment",
        "cdata",
        "instruction",
        "other namespace",
        "longer name",
      ),
      { maxLength: 8 },
    ),
  })
  .map(({ word, link, rebound, between }) => {
    const named = (localName: string) =>
      word === "" ? localName : `${word}:${localName}`;
    const declares = `xmlns${word === "" ? "" : `:${word}`}="${WORD}"`;
    const section = (content = "") =>
      `<${named("sectPr")} a=">"><${named("ref")} ${link}:id='7' b="/>"/>${content}</${named("sectPr")}>`;
    const written = {
      text: `<${named("p")}>sectPr / 1</${named("p")}>`,
      p: `<${named("p")}${rebound ? ` ${declares}` : ""}/>`,
      section: section(),
      "section in a paragraph": `<${named("p")}${rebound ? ` ${declares}` : ""}>${section()}</${named("p")}>`,
      "changed section": section(
        `<${named("sectPrChange")}><${named("sectPr")}/></${named("sectPrChange")}>`,
      ),
      comment: `<!-- <${named("sectPr")}> -->`,
      cdata: `<${named("p")}><![CDATA[<${named("sectPr")}>]]></${named("p")}>`,
      instruction: `<?note <${named("sectPr")}>?>`,
      "other namespace": `<o:sectPr xmlns:o="urn:other"/>`,
      "longer name": `<${named("sectPrChange")}/>`,
    };
    return `<?xml version="1.0"?><!-- <a> --><${named("document")} ${declares} xmlns:${link}="${LINK}">${between.map((kind) => written[kind]).join("")}</${named("document")}>`;
  });

describe("namespaces of a part", () => {
  const words: ReadonlySet<string> = new Set([WORD]);
  const links: ReadonlySet<string> = new Set([LINK]);

  test("elements and attributes have the namespace another XML reader gives them", async () => {
    await assertProperty(
      "elements and attributes have the namespace another XML reader gives them",
      fc.property(namespacedPart, (xml) => {
        expect(
          readAll(xml).map((read) => [
            read.namespace,
            read.localName,
            namespacedAttributeOf(read, {
              namespaces: links,
              localName: "id",
            }) ?? null,
          ]),
        ).toEqual(
          slimdom
            .parseXmlDocument(xml)
            .getElementsByTagNameNS("*", "*")
            .map((read) => [
              read.namespaceURI ?? undefined,
              read.localName,
              read.getAttributeNS(LINK, "id"),
            ]),
        );
      }),
      { numRuns: 200 },
    );
  });

  test("containers read alone are what the whole part has in them", async () => {
    await assertProperty(
      "containers read alone are what the whole part has in them",
      fc.property(namespacedPart, (xml) => {
        const all = readAll(xml);
        const containers = all.filter(
          ({ localName, namespace }) =>
            localName === "sectPr" && namespace === WORD,
        );
        const plain = (elements: readonly PartElement[] | null) =>
          elements?.map(({ scope: _scope, ...read }) => read);
        const read = readContainerElements({
          xml,
          container: { namespaces: words, localName: "sectPr" },
          keep: () => true,
        });
        expect(plain(read)).toEqual(
          plain(
            all.filter(({ start, end }) =>
              containers.some(
                (container) => container.start <= start && end <= container.end,
              ),
            ),
          ),
        );
      }),
      { numRuns: 200 },
    );
  });

  test("written markup declares the prefixes its place does not bind", () => {
    const [root] = readAll(`<w:a xmlns:w="${WORD}" xmlns:r="urn:other"/>`);
    expect(
      missingDeclarations(root ?? panic("The part has no root"), {
        w: WORD,
        r: LINK,
        x: "urn:x",
      }),
    ).toBe(` xmlns:r="${LINK}" xmlns:x="urn:x"`);
  });

  test("a part that names the namespace further in, or is cut off, has no containers", () => {
    for (const xml of [
      `<a><w:sectPr xmlns:w="${WORD}"/></a>`,
      `<w:a xmlns:w="${WORD}"><w:sectPr>`,
      `<w:a xmlns:w="${WORD}"><!-- `,
      "text",
    ]) {
      expect(
        readContainerElements({
          xml,
          container: { namespaces: words, localName: "sectPr" },
          keep: () => true,
        }),
      ).toBeNull();
    }
  });
});

describe("editing a part", () => {
  test("text added to an element is its content, whatever tag it has", async () => {
    await assertProperty(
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

  test("an empty-element tag opens however it closes", () => {
    const xml = "<a><b / ></a>";
    const into = readAll(xml)[1] ?? panic("The part has no second element");
    expect(
      editPart(xml, [insertion({ xml, into, at: "end", text: "/" })]),
    ).toBe("<a><b >/</b></a>");
  });

  test("edits are made in the order of the text", () => {
    const edits = [
      { start: 4, end: 6, text: "" },
      { start: 1, end: 3, text: "B" },
      { start: 1, end: 1, text: "<" },
      { start: 4, end: 4, text: "|" },
    ];
    expect(editPart("abcdefg", edits)).toBe("a<Bd|g");
  });

  test("edits of the same text are a mistake", () => {
    for (const second of [
      { start: 2, end: 4, text: "" },
      { start: 1, end: 5, text: "" },
      { start: 2, end: 2, text: "x" },
    ]) {
      expect(() =>
        editPart("abcdefg", [{ start: 1, end: 3, text: "" }, second]),
      ).toThrow("overlap");
    }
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
