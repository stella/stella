import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { enumeratedItems } from "./enumerated-text.logic";

const itemTexts = (text: string) =>
  enumeratedItems(text)?.map(({ start, end }) => text.slice(start, end)) ??
  null;

// The legal sentence of a Czech Supreme Administrative Court judgment, as the
// publisher files it: three numbered sentences joined by "; ".
const PUBLISHED =
  "I. Nabídka služby za úplatu je obchodní praktikou ve smyslu zákona.; " +
  "II. Zpoplatnění hovoru na lince podpory je informací podstatnou pro rozhodnutí spotřebitele.; " +
  "III. Rozhodnutím o přestupku se nemění povinnosti podle čl. II odst. 1 směrnice.";

describe("a numbered list written as one text", () => {
  test("the publisher's legal sentences become one item each, markers kept", () => {
    expect(itemTexts(PUBLISHED)).toEqual([
      "I. Nabídka služby za úplatu je obchodní praktikou ve smyslu zákona.",
      "II. Zpoplatnění hovoru na lince podpory je informací podstatnou pro rozhodnutí spotřebitele.",
      "III. Rozhodnutím o přestupku se nemění povinnosti podle čl. II odst. 1 směrnice.",
    ]);
    expect(enumeratedItems(PUBLISHED)?.map(({ marker }) => marker)).toEqual([
      "I.",
      "II.",
      "III.",
    ]);
  });

  test("a list of two complete items still splits", () => {
    expect(itemTexts("I. První.; II. Druhá.")).toEqual([
      "I. První.",
      "II. Druhá.",
    ]);
  });

  test("lines, arabic numbers and letters are lists too", () => {
    expect(itemTexts("I. První věta.\nII. Druhá věta.")).toEqual([
      "I. První věta.",
      "II. Druhá věta.",
    ]);
    expect(itemTexts("1. První bod.; 2. Druhý bod.; 3. Třetí bod.")).toEqual([
      "1. První bod.",
      "2. Druhý bod.",
      "3. Třetí bod.",
    ]);
    expect(itemTexts("a) prvé písmeno; b) druhé písmeno")).toEqual([
      "a) prvé písmeno",
      "b) druhé písmeno",
    ]);
  });

  test("a text that is not wholly such a list is left as it is", () => {
    for (const text of [
      // A numeral inside a sentence is not a marker.
      "Soud vyložil čl. II odst. I smlouvy; II. senát nerozhodoval.",
      "Podle čl. II. směrnice; zákon platí.",
      // A single item is no list.
      "I. Jediná právní věta.",
      // The list must open the text.
      "Právní věta: I. První.; II. Druhá.",
      "II. Druhá.; III. Třetí.",
      // A skipped, repeated or out-of-order number.
      "I. První.; III. Třetí.",
      "I. První.; II. Druhá.; IV. Čtvrtá.",
      "I. První.; II. Druhá.; II. Znovu druhá.",
      "I. První.; III. Třetí.; II. Druhá.",
      // A marker after a comma or inside a sentence is not after a separator.
      "I. První, II. druhá.",
      "I. První věta podle nálezu sp. zn. II. ÚS 1/20.",
      // A marker without text after it, alone or after the last item.
      "I. První.; II.",
      "I. První.; II. Druhá.; III.",
      // An out-of-order marker the list could never reach.
      "I. První.; II. Druhá.; L. Padesátá.",
      "1. První.; 2. Druhý.; 100. Stý.",
      "",
    ]) {
      expect({ text, items: enumeratedItems(text) }).toEqual({
        text,
        items: null,
      });
    }
  });

  test("the items and the separators between them are the text, character for character", async () => {
    const sentence = fc
      .stringMatching(/^[A-ZÁČŘŠŽ][a-záčďéěíňóřšťúůýž ,()§]{0,40}\.$/u)
      .filter((value) => !/[;\n]/u.test(value));
    const separator = fc.constantFrom("; ", ";  ", "\n", " \n", "\n\n");
    const family = fc.constantFrom(
      (position: number) =>
        ["I.", "II.", "III.", "IV.", "V.", "VI.", "VII."][position - 1] ?? "",
      (position: number) => `${String(position)}.`,
      (position: number) => `${"abcdefg".charAt(position - 1)})`,
    );
    await assertProperty(
      "the items and the separators between them are the text, character for character",
      fc.asyncProperty(
        fc.array(sentence, { minLength: 2, maxLength: 7 }),
        fc.array(separator, { minLength: 6, maxLength: 6 }),
        family,
        async (sentences, separators, markerAt) => {
          const parts = sentences.map(
            (body, index) => `${markerAt(index + 1)} ${body}`,
          );
          let text = parts[0] ?? "";
          for (let index = 1; index < parts.length; index++) {
            text += `${separators[index - 1] ?? "; "}${parts[index] ?? ""}`;
          }
          const items = enumeratedItems(text);
          expect(
            items?.map(({ start, end }) => text.slice(start, end)),
          ).toEqual(parts);
          // Rebuild the text from the items and what lies between them:
          // nothing is dropped or altered but the separators.
          let rebuilt = "";
          let cursor = 0;
          for (const item of items ?? []) {
            const between = text.slice(cursor, item.start);
            expect(/^(?:;[ \t]+|[ \t]*\n[ \t\n]*)?$/u.test(between)).toBe(true);
            rebuilt += between + text.slice(item.start, item.end);
            cursor = item.end;
          }
          expect(rebuilt).toBe(text);
          await Promise.resolve();
        },
      ),
    );
  });
});
