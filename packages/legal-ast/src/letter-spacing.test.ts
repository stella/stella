import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { collapsePrintedSpacing } from "@stll/text-normalize";

import type { Block } from "./document-ast.js";
import { plainTextOf } from "./document-ast.js";
import { whitespaceEdits } from "./inline-line.js";
import { withAttestedLetterSpacing } from "./letter-spacing.js";

const czechWord = fc.stringMatching(
  /^[A-Za-zÁČĎÉĚÍŇÓŘŠŤÚŮÝŽáčďéěíňóřšťúůýž]{2,12}$/u,
);

describe("withAttestedLetterSpacing", () => {
  const paragraphOf = (plainText: string): Block => ({
    id: "b1",
    anchorId: "p-1",
    type: "paragraph",
    inlines: [{ type: "text", text: plainText }],
    plainText,
  });

  const witness = paragraphOf("Povinný může podat návrh.");

  test("reads a word spaced unevenly inside a sentence as the word the decision prints intact elsewhere", () => {
    const [spaced] = withAttestedLetterSpacing([
      paragraphOf("Nesplní-li povinný, m ů že oprávněný podat návrh."),
      witness,
    ]);
    expect(spaced?.plainText).toBe(
      "Nesplní-li povinný, může oprávněný podat návrh.",
    );
    expect(spaced?.type === "paragraph" ? spaced.inlines : []).toEqual([
      { type: "text", text: "Nesplní-li povinný, může oprávněný podat návrh." },
    ]);
  });

  test("leaves the same spacing when the decision never prints the word", () => {
    const blocks = [paragraphOf("Nesplní-li povinný, m ů že oprávněný.")];
    expect(withAttestedLetterSpacing(blocks)).toEqual(blocks);
  });

  test("never changes a character that is not whitespace, and is idempotent", async () => {
    await assertProperty(
      "never changes a character that is not whitespace, and is idempotent",
      fc.property(
        fc.constantFrom("m ů že", "m ůže", "m ů ž e", "mů ž e", "může"),
        fc.array(czechWord, { minLength: 0, maxLength: 4 }),
        fc.array(czechWord, { minLength: 0, maxLength: 4 }),
        (spelled, before, after) => {
          const text = [...before, spelled, ...after].join(" ");
          const blocks = [paragraphOf(text), witness];
          const once = withAttestedLetterSpacing(blocks);
          const [first] = once;
          expect(first?.plainText.replaceAll(/\s/gu, "")).toBe(
            text.replaceAll(/\s/gu, ""),
          );
          for (const block of once) {
            if (block.type === "paragraph") {
              expect(block.plainText).toBe(plainTextOf(block.inlines).trim());
            }
          }
          expect(withAttestedLetterSpacing(once)).toEqual(once);
        },
      ),
    );
  });

  // A spaced word split across formatting nodes cannot be read inside one
  // node; the block's text must then still say what its inlines say.
  test("derives the block's text from its repaired inlines", () => {
    const [mixed] = withAttestedLetterSpacing([
      {
        id: "b2",
        anchorId: "p-2",
        type: "paragraph",
        inlines: [
          { type: "text", text: "m ů že a m " },
          { type: "bold", children: [{ type: "text", text: "ů že" }] },
        ],
        plainText: "m ů že a m ů že",
      },
      witness,
    ]);
    expect(mixed?.type).toBe("paragraph");
    if (mixed?.type !== "paragraph") {
      return;
    }
    expect(mixed.plainText).toBe(plainTextOf(mixed.inlines).trim());
    expect(mixed.plainText).toBe("může a m ů že");
  });
});

test("printed spacing edits fit the original whitespace runs", async () => {
  const check = (text: string) => {
    const folded = collapsePrintedSpacing(text);
    expect(whitespaceEdits(text, folded)).toBeDefined();
    expect(folded).not.toContain("  ");
    expect(collapsePrintedSpacing(folded)).toBe(folded);
  };
  check("A B\u00a0C D");
  expect(collapsePrintedSpacing("a b\u00a0c d")).toBe("ab cd");
  expect(
    collapsePrintedSpacing("A\u00a0B\u00a0C v\u00a0t a k t o :"),
  ).not.toContain("ABCv");
  await assertProperty(
    "printed spacing edits fit the original whitespace runs",
    fc.property(
      fc.array(
        fc.constantFrom(
          "A",
          "B",
          "a",
          "s",
          "中",
          ".",
          " ",
          "  ",
          "\u00a0",
          "\t",
          "\r",
          "\n",
          "\u202f",
          "\u2009",
          "\u2007",
          "\u3000",
          "\u2028",
          "\ufeff",
        ),
        { maxLength: 65 },
      ),
      (parts) => check(parts.join("")),
    ),
  );
});
