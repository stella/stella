import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  inDocumentLinkTargets,
  noteCallHref,
  relinkInlines,
  resolveNoteCallLinks,
  unwrapDanglingLinks,
} from "@stll/case-law-parsers/note-call-links";
import {
  STRUCTURE_FIDELITY_RULES,
  structureFidelityIn,
} from "@stll/case-law-parsers/structure-fidelity";
import {
  type Block,
  hasInlineChildren,
  type Inline,
} from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

const paragraph = (
  index: number,
  inlines: Inline[],
  note?: { label: string; noteId: string },
): Block => ({
  id: `b${String(index)}`,
  anchorId: `p-${String(index)}`,
  type: "paragraph",
  role: "argumentation",
  inlines,
  plainText: inlines
    .map((inline) => ("text" in inline ? inline.text : ""))
    .join(""),
  ...(note === undefined ? {} : { note: { type: "footnote", ...note } }),
});

const call = (noteId: string, mark: string): Inline => ({
  type: "link",
  href: noteCallHref(noteId),
  children: [{ type: "superscript", children: [{ type: "text", text: mark }] }],
});

const noteRules = (blocks: readonly Block[]) =>
  structureFidelityIn(blocks)
    .filter(
      ({ rule }) =>
        rule === STRUCTURE_FIDELITY_RULES.UNCALLED_NOTE ||
        rule === STRUCTURE_FIDELITY_RULES.DANGLING_LINK,
    )
    .map(({ rule, anchorId }) => `${rule} ${anchorId}`);

test("a call names its note by noteId and lands on the note's first block", () => {
  const blocks = [
    paragraph(0, [{ type: "text", text: "Held" }, call("t-1", "*1")]),
    paragraph(1, [{ type: "text", text: "Language of the case." }], {
      label: "*1",
      noteId: "t-1",
    }),
    paragraph(2, [{ type: "text", text: "Second paragraph." }], {
      label: "*1",
      noteId: "t-1",
    }),
  ];
  resolveNoteCallLinks(blocks);
  expect(inDocumentLinkTargets(blocks)).toEqual(new Set(["p-1"]));
  expect(noteRules(blocks)).toEqual([]);
});

test("a call to a note the document lacks keeps only its words", () => {
  const blocks = [
    paragraph(0, [{ type: "text", text: "Held" }, call("t-9", "*9")]),
  ];
  resolveNoteCallLinks(blocks);
  expect(blocks[0]).toMatchObject({
    inlines: [
      { type: "text", text: "Held" },
      { type: "superscript", children: [{ type: "text", text: "*9" }] },
    ],
  });
  expect(inDocumentLinkTargets(blocks)).toEqual(new Set());
});

test("a link to an anchor no block carries keeps only its words", () => {
  const blocks = [
    paragraph(0, [
      { type: "text", text: "see " },
      {
        type: "link",
        href: "#_Ref222834794",
        children: [{ type: "text", text: "point 4" }],
      },
      { type: "text", text: " and " },
      {
        type: "link",
        href: "#p-1",
        children: [{ type: "text", text: "below" }],
      },
    ]),
    paragraph(1, [{ type: "text", text: "Below." }]),
  ];
  expect(noteRules(blocks)).toEqual(["dangling-link _Ref222834794"]);
  unwrapDanglingLinks(blocks);
  expect(blocks[0]).toMatchObject({
    inlines: [
      { type: "text", text: "see point 4 and " },
      { type: "link", href: "#p-1" },
    ],
  });
  expect(noteRules(blocks)).toEqual([]);
});

test("a labelled note no call reaches is a finding; an unlabelled one is not", () => {
  const blocks = [
    paragraph(0, [{ type: "text", text: "Held." }]),
    paragraph(1, [{ type: "text", text: "Language of the case." }], {
      label: "*1",
      noteId: "t-1",
    }),
    paragraph(2, [{ type: "text", text: "Unnumbered remark." }], {
      label: " ",
      noteId: "t-2",
    }),
  ];
  expect(noteRules(blocks)).toEqual(["uncalled-note p-1"]);
});

const leaf = fc.oneof(
  fc.record({
    type: fc.constant("text" as const),
    text: fc.string({ minLength: 1, maxLength: 4 }),
  }),
  fc.constant({ type: "text" as const, text: "x", anonymized: true as const }),
);
const run: fc.Arbitrary<Inline[]> = fc.array(
  fc.oneof(
    leaf,
    fc.record({
      type: fc.constant("italic" as const),
      children: fc.array(leaf, { minLength: 1, maxLength: 3 }),
    }),
    fc.record({
      type: fc.constant("link" as const),
      href: fc.constantFrom("https://example.org/", "#p-0"),
      children: fc.array(leaf, { minLength: 1, maxLength: 3 }),
    }),
  ),
  { maxLength: 6 },
);

test("a run whose links all stay is kept exactly as the walk built it", async () => {
  await assertProperty(
    "a run whose links all stay is kept exactly as the walk built it",
    fc.property(run, (inlines) => {
      const kept = relinkInlines(inlines, () => undefined);
      expect(kept).toEqual(inlines);
      expect(kept.every((node, index) => node === inlines[index])).toBe(true);
    }),
  );
});

/** The run's words, and beside each code unit whether it is anonymized. */
const wordsOf = (
  inlines: readonly Inline[],
): { text: string; anonymized: string } => {
  let text = "";
  let anonymized = "";
  const walk = (nodes: readonly Inline[]): void => {
    for (const inline of nodes) {
      if (inline.type === "text") {
        text += inline.text;
        anonymized += (inline.anonymized === true ? "1" : "0").repeat(
          inline.text.length,
        );
      } else if (hasInlineChildren(inline)) {
        walk(inline.children);
      }
    }
  };
  walk(inlines);
  return { text, anonymized };
};

test("unwrapping keeps every word, in order, and every anonymized flag", async () => {
  await assertProperty(
    "unwrapping keeps every word, in order, and every anonymized flag",
    fc.property(run, (inlines) => {
      const unwrapped = relinkInlines(inlines, () => null);
      expect(wordsOf(unwrapped)).toEqual(wordsOf(inlines));
      expect(unwrapped.some((inline) => inline.type === "link")).toBe(false);
    }),
  );
});
