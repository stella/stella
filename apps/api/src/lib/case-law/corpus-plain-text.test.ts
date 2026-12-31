import { expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Inline } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import {
  corpusBlockTextProjection,
  projectCorpusFulltext,
} from "@/api/lib/case-law/corpus-plain-text";

const noteCall = (label: string, href = "#note"): Inline => ({
  type: "link",
  href,
  children: [
    { type: "superscript", children: [{ type: "text", text: label }] },
  ],
});

test("note calls delimit digits on both sides in corpus text", async () => {
  const digits = fc.stringMatching(/^[0-9]{1,6}$/u);
  await assertProperty(
    "note calls delimit digits on both sides in corpus text",
    fc.property(digits, digits, digits, (before, label, after) => {
      const body = {
        plainText: before + label + after,
        inlines: [
          { type: "text", text: before },
          { type: "bold", children: [noteCall(label)] },
          { type: "text", text: after },
        ] satisfies Inline[],
      };
      const note = {
        anchorId: "note",
        note: { label },
        plainText: "See file.",
      };
      const project = corpusBlockTextProjection([body, note]);
      expect(project(body)).toBe(`${before}[${label}]${after}`);
      expect(project(body).match(/\d+/gu)).toEqual([before, label, after]);
    }),
  );
});

test("table note calls preserve cell separators and existing brackets", () => {
  const body = {
    plainText: "20315\t2031^2",
    rows: [
      [
        {
          plainText: "20315",
          inlines: [{ type: "text", text: "2031" }, noteCall("[5]", "#n%205")],
        },
        {
          plainText: "2031^2",
          inlines: [
            { type: "text", text: "2031" },
            noteCall("2", "#ordinary-link"),
          ],
        },
      ],
    ] satisfies { plainText: string; inlines: Inline[] }[][],
  };
  const note = {
    anchorId: "n 5",
    plainText: "See file.",
    note: { label: "5" },
  };
  const project = corpusBlockTextProjection([body, note]);
  expect(project(body)).toBe("2031[5]\t2031^2");
});

test("stored full text retains surrounding lines and the link's spaces", () => {
  const body = {
    plainText: "2016 5 record",
    inlines: [
      { type: "text", text: "2016" },
      noteCall(" 5 "),
      { type: "text", text: "record" },
    ] satisfies Inline[],
  };
  const note = {
    anchorId: "note",
    note: { label: "5" },
    plainText: "See file.",
  };
  const fulltext = "Title\n2016 5 record\nSee file.\nPublisher footer";
  expect(projectCorpusFulltext([body, note], fulltext)).toBe(
    "Title\n2016 [5] record\nSee file.\nPublisher footer",
  );
});

test("a date's note call and a prose reference can target the same note", () => {
  const body = {
    plainText: "18. 2. 20315; see note 5.",
    inlines: [
      { type: "text", text: "18. 2. 2031" },
      noteCall("5", "#n%3a5"),
      { type: "text", text: "; " },
      {
        type: "link",
        href: "#n%3a5",
        children: [{ type: "text", text: "see note 5" }],
      },
      { type: "text", text: "." },
    ] satisfies Inline[],
  };
  const note = {
    anchorId: "n:5",
    note: { label: "5)" },
    plainText: "See file.",
  };
  expect(corpusBlockTextProjection([body, note])(body)).toBe(
    "18. 2. 2031[5]; see note 5.",
  );
});

test("stored full text matches publisher printed runs when block plainText uses caret superscripts", () => {
  const body = {
    plainText: "v roce 2016^5 rozhodl",
    inlines: [
      { type: "text", text: "v roce 2016" },
      noteCall("5"),
      { type: "text", text: " rozhodl" },
    ] satisfies Inline[],
  };
  const note = {
    anchorId: "note",
    note: { label: "5" },
    plainText: "See file.",
  };
  const fulltext = "Title\nv roce 20165 rozhodl\nSee file.\nFooter";
  expect(projectCorpusFulltext([body, note], fulltext)).toBe(
    "Title\nv roce 2016[5] rozhodl\nSee file.\nFooter",
  );
});

test("adding note brackets preserves the stored spacing reading", () => {
  const note = { anchorId: "note", note: { label: "5" }, plainText: "Note." };
  for (const word of ["xyzq", "x y z q"]) {
    const body = {
      plainText: `Text ${word} text 5`,
      inlines: [
        { type: "text", text: "Text x y z q text " },
        noteCall("5"),
      ] satisfies Inline[],
    };
    expect(corpusBlockTextProjection([body, note])(body)).toBe(
      `Text ${word} text [5]`,
    );
  }
});
